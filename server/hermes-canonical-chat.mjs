import { randomUUID } from 'node:crypto';
import { HermesError, hermesProfile, hermesResource, hermesSessionKey, hermesNativeSessionKey, parseHermesSessionKey } from './hermes-client.mjs';
import { messageContentText, chatMessageText, isCompactionSummary, isSlashCommandTurn } from './hermes-content.mjs';
import { TERMINAL_RUNS, runFingerprint } from './hermes-run-journal.mjs';
import { createHermesAttachments } from './hermes-attachments.mjs';
import { workspaceUploads } from './workspace-uploads.mjs';
import { hermesActivityFeed } from './hermes-activity.mjs';

const iso = value => {
  const date = new Date(typeof value === 'number' ? value * 1000 : value);
  return value && Number.isFinite(date.getTime()) ? date.toISOString() : '';
};
const nativeStatus = receipt => {
  if (receipt.status === 'terminal') {
    if (!TERMINAL_RUNS.has(receipt.outcome)) throw new HermesError(502, 'Hermes returned an unknown terminal outcome.', 'HERMES_PROTOCOL_ERROR');
    return receipt.outcome;
  }
  if (!['queued', 'started', 'unknown'].includes(receipt.status)) throw new HermesError(502, 'Hermes returned an invalid admission state.', 'HERMES_PROTOCOL_ERROR');
  return receipt.status === 'started' ? 'running' : receipt.status;
};
// Native settlements carry an already-redacted reason (gateway/session_results.py). Surface a
// bounded, single-line form so a failed turn is actionable; the generic sentence names no cause.
const failureReason = receipt => {
  const result = receipt?.result && typeof receipt.result === 'object' ? receipt.result : {};
  const reason = [result.error, result.turn_exit_reason].find(value => typeof value === 'string' && value.trim());
  return typeof reason === 'string'
    ? reason.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 300) : '';
};

const ACTIVITY_EVENTS = new Set([
  'message.delta', 'message.complete', 'session.replay_gap',
  'tool.start', 'tool.started', 'tool.complete', 'tool.completed', 'tool.generating',
  'reasoning.delta', 'reasoning.available', 'thinking.delta',
  'subagent.spawn_requested', 'subagent.start', 'subagent.progress', 'subagent.thinking', 'subagent.tool', 'subagent.complete',
  'agent.print',
]);

function describeActivity(event) {
  const type = event.type;
  const payload = event.payload || {};
  if (type === 'tool.start' || type === 'tool.started') {
    const rawTool = String(payload.name || payload.tool || 'tool').toLowerCase();
    const preview = String(payload.preview || payload.args_text || '').replace(/\s+/g, ' ').trim();
    if (rawTool.includes('search') || rawTool.includes('tavily') || rawTool.includes('google')) {
      const match = preview.match(/(?:query|q)["':\s]+([^"',}\]]+)/i);
      const query = (match ? match[1] : preview).replace(/["'{}[\]]/g, '').trim();
      return { label: query ? `Searching about ${query.slice(0, 36)}…` : 'Searching…', tool: rawTool, phase: 'tool' };
    }
    if (rawTool.includes('terminal') || rawTool.includes('bash') || rawTool.includes('exec') || rawTool === 'sh') {
      const lower = preview.toLowerCase();
      if (lower.includes('gh ') || lower.includes('github')) return { label: 'Accessing GitHub…', tool: rawTool, phase: 'tool' };
      if (lower.includes('git ')) return { label: 'Running git command…', tool: rawTool, phase: 'tool' };
      if (lower.includes('npm ') || lower.includes('pnpm ') || lower.includes('yarn ')) return { label: 'Running package manager…', tool: rawTool, phase: 'tool' };
      if (lower.includes('python ') || lower.includes('node ')) return { label: 'Running script…', tool: rawTool, phase: 'tool' };
      return { label: preview ? `Running ${preview.slice(0, 32)}…` : 'Running terminal command…', tool: rawTool, phase: 'tool' };
    }
    if (rawTool.includes('browser')) return { label: 'Accessing browser…', tool: rawTool, phase: 'tool' };
    if (rawTool.includes('read_file') || rawTool.includes('file_read')) return { label: 'Reading file…', tool: rawTool, phase: 'tool' };
    if (rawTool.includes('write_file') || rawTool.includes('edit_file')) return { label: 'Writing file…', tool: rawTool, phase: 'tool' };
    if (rawTool.includes('delegate') || rawTool.includes('subagent')) return { label: 'Delegating to subagent…', tool: rawTool, phase: 'tool' };
    const cleanName = rawTool.replace(/_/g, ' ');
    return { label: `Using ${cleanName}…`, tool: rawTool, phase: 'tool' };
  }
  if (type === 'tool.completed' || type === 'tool.complete') {
    const rawTool = String(payload.name || payload.tool || 'tool').toLowerCase().replace(/_/g, ' ');
    return { label: `Finished ${rawTool}`, phase: 'tool' };
  }
  if (type === 'subagent.start' || type === 'subagent.spawn_requested') {
    return { label: 'Subagent started…', phase: 'subagent' };
  }
  if (type === 'subagent.progress' || type === 'subagent.tool') {
    return { label: 'Subagent working…', phase: 'subagent' };
  }
  if (type === 'subagent.complete') {
    return { label: 'Subagent completed task', phase: 'subagent' };
  }
  if (type === 'reasoning.delta' || type === 'reasoning.available' || type === 'thinking.delta') {
    return { label: 'Thinking…', phase: 'thinking' };
  }
  if (type === 'tool.generating') {
    return { label: 'Preparing tool call…', phase: 'tool' };
  }
  return null;
}

/** Translate custom chat UX into the one native session/FIFO owner, without exposing raw RPC. */
export function createHermesCanonicalChatRoutes({ bridge, client, journal, httpChat, stateDir, workspaceRoot, attachmentSecret = randomUUID(), onCompleted, onFailed, onApproval, recoverCompleted = false, telemetry, team, cronDelivery, exchanges }) {
  const attachments = createHermesAttachments({ bridge, client, secret: attachmentSecret });
  const uploads = workspaceUploads({ stateDir, workspaceRoot, reference: attachments.reference });
  const observed = new Set();
  const prompts = new Map();
  const refreshes = new Map();
  const canonicalRuns = profile => journal.list(profile).filter(run => parseHermesSessionKey(run.key).transport === 'canonical');
  // Observe retained terminal receipts after restart to recover file delivery.
  // These reads never resubmit a model turn or replay tool side effects.
  const deliveryRecovery = new Set(recoverCompleted ? canonicalRuns().filter(run => run.status === 'completed').map(run => run.key) : []);
  const measuredSettlements = new Set();
  const mainCreations = new Map();
  const rpc = (owner, method, params = {}) => bridge.rpc(owner.profile, method, { session_id: owner.sessionId, ...params });
  const promptId = (key, prompt) => 'native-' + runFingerprint({ key, id: prompt.prompt_id, generation: prompt.execution_generation });
  const revision = (owner, admissionId, generation, epoch) => runFingerprint({ ...owner, admissionId, generation, epoch });

  const refresh = key => {
    if (refreshes.has(key)) return refreshes.get(key);
    const work = (async () => {
      const owner = parseHermesSessionKey(key);
      const snapshot = await rpc(owner, 'session.resume');
      if (snapshot.session_id !== owner.sessionId || !Array.isArray(snapshot.pending) || !Array.isArray(snapshot.prompts)
        || !Array.isArray(snapshot.messages) || !Number.isSafeInteger(snapshot.authority_epoch) || snapshot.authority_epoch <= 0
        || !Number.isSafeInteger(snapshot.execution_generation) || snapshot.execution_generation < 0) {
        throw new HermesError(502, 'Hermes returned another conversation or an invalid snapshot.', 'HERMES_PROTOCOL_ERROR');
      }
      observed.add(key);
      if (!snapshot.pending.length) observed.delete(key);
      for (const [id, item] of prompts) if (item.key === key) prompts.delete(id);
      for (const prompt of snapshot.prompts) {
        if (!['clarify', 'approval'].includes(prompt.kind) || typeof prompt.prompt_id !== 'string'
          || !Number.isSafeInteger(prompt.execution_generation) || prompt.execution_generation < 0) continue;
        if (prompt.kind === 'approval') onApproval?.({ profile: owner.profile, sessionId: owner.sessionId, admissionId: promptId(key, prompt) });
        prompts.set(promptId(key, prompt), { key, owner, prompt });
      }
      let record = journal.get(key);
      // Lost acceptance can be recovered by observation of the native pending
      // ledger. This is a read, never a replay of the submitted input.
      if (record && !record.runId && !TERMINAL_RUNS.has(record.status)) {
        const accepted = snapshot.pending.find(item => item.input_id === record.requestKey && item.text === record.input);
        if (accepted) record = await journal.update(key, record.requestKey, { runId: accepted.admission_id, status: nativeStatus(accepted) });
      }
      let receipt;
      if (record?.runId) {
        try { receipt = await rpc(owner, 'prompt.receipt', { admission_id: record.runId, include_result: true }); }
        catch (error) {
          if (error.code !== 'not_found') throw error;
          if (!TERMINAL_RUNS.has(record.status)) record = await journal.update(key, record.requestKey, { status: 'unavailable' });
        }
        if (receipt) {
          if (receipt.admission_id !== record.runId || receipt.ref?.session_id !== owner.sessionId) {
            throw new HermesError(502, 'Hermes returned another admission’s receipt.', 'HERMES_PROTOCOL_ERROR');
          }
          record = await journal.update(key, record.requestKey, { status: nativeStatus(receipt),
            ...(Number.isSafeInteger(receipt.execution_generation) ? { generation: receipt.execution_generation } : {}) });
          const measurementKey = `${owner.profile}:${record.runId}`;
          if (telemetry && TERMINAL_RUNS.has(record.status) && !measuredSettlements.has(measurementKey)) {
            measuredSettlements.add(measurementKey);
            if (measuredSettlements.size > 2000) measuredSettlements.delete(measuredSettlements.values().next().value);
            telemetry.record(owner.profile, 'turn.settlement', Math.max(0, Date.now() - record.submittedAt), record.status === 'completed' ? 'ok' : record.status === 'cancelled' ? 'cancelled' : record.status === 'failed' ? 'error' : 'unknown', { runId: record.runId });
          }
          if (record.status === 'failed') onFailed?.({ profile: owner.profile, sessionId: owner.sessionId, admissionId: record.runId, createdAt: record.submittedAt });
          if (record.status === 'completed') onCompleted?.({ profile: owner.profile, sessionId: owner.sessionId, admissionId: record.runId, createdAt: record.submittedAt,
            input: record.input || '', output: messageContentText(receipt.result?.final_response) });
        }
      }
      // Native work from another attached viewer also fences new UI submissions.
      const active = snapshot.pending.find(item => item.status === 'started' || item.status === 'unknown') || snapshot.pending[0];
      const current = active || receipt;
      const runId = current?.admission_id || record?.runId || null;
      let status = current ? nativeStatus(current) : record?.status;
      if (status === 'running' && snapshot.prompts.some(prompt => prompt.kind === 'approval')) status = 'waiting_for_approval';
      const generation = current?.execution_generation ?? snapshot.execution_generation;
      const epoch = snapshot.authority_epoch;
      const run = status ? { runId, status: !runId && !TERMINAL_RUNS.has(status) ? 'unknown' : status,
        submittedAt: record ? new Date(record.submittedAt).toISOString() : '',
        revision: revision(owner, runId, generation, epoch), canRecover: false,
        canResolveUnknown: status === 'unknown' && Boolean(runId) && Number.isSafeInteger(generation),
        questions: snapshot.prompts.filter(prompt => prompt.kind === 'clarify').map(prompt => ({
          id: promptId(key, prompt), generation: prompt.execution_generation, question: String(prompt.question || ''),
          choices: Array.isArray(prompt.choices) ? prompt.choices.filter(choice => typeof choice === 'string') : [], multiSelect: prompt.multi_select === true })) } : null;
      return { owner, snapshot, record, receipt, run, generation };
    })();
    refreshes.set(key, work);
    work.finally(() => { if (refreshes.get(key) === work) refreshes.delete(key); }).catch(() => undefined);
    return work;
  };
  // scanProfile currently returns an array synchronously. Catch both thrown
  // errors and rejected promises without letting optional delivery break chat.
  const scanCron = async profile => {
    try { await cronDelivery?.scanProfile(profile); }
    catch { console.warn('[cron-delivery] Chat delivery scan failed; background polling will retry.'); }
  };
  const reconcile = async profile => {
    if (profile) await scanCron(profile);
    const keys = new Set([...observed].filter(key => !profile || parseHermesSessionKey(key).profile === profile));
    for (const record of canonicalRuns(profile)) if (!TERMINAL_RUNS.has(record.status)) keys.add(record.key);
    const recovery = [...deliveryRecovery].filter(key => !profile || parseHermesSessionKey(key).profile === profile).slice(0, 10);
    recovery.forEach(key => keys.add(key));
    return Promise.allSettled([...keys].map(async key => {
      try { const result = await refresh(key); deliveryRecovery.delete(key); return result; }
      catch (error) {
        if (deliveryRecovery.delete(key)) deliveryRecovery.add(key);
        throw error;
      }
    }));
  };
  const admit = async (owner, key, run, content) => {
    const finish = telemetry?.start(owner.profile, 'turn.admission');
    let submitted = false;
    try {
      team?.registerSession(owner.profile, owner.sessionId);
      submitted = true;
      const accepted = await rpc(owner, 'prompt.submit', { submission_id: run.requestKey, text: content,
        ...(run.attachments?.length ? { attachments: run.attachments } : {}) });
      hermesResource(accepted.admission_id);
      if (accepted.ref?.session_id !== owner.sessionId) throw new HermesError(502, 'Hermes admitted another conversation.', 'HERMES_PROTOCOL_ERROR');
      await journal.update(key, run.requestKey, { runId: accepted.admission_id, status: nativeStatus(accepted) });
      observed.add(key);
      finish?.('ok', { runId: accepted.admission_id });
      return accepted;
    } catch (error) {
      finish?.(submitted ? 'unknown' : 'refused');
      await journal.update(key, run.requestKey, { status: !submitted || ['invalid_params', 'permission_denied', 'not_found', 'admission_conflict', 'profile_mismatch'].includes(error.code) ? 'failed' : 'unknown' });
      throw error;
    }
  };
  const sessions = async profile => {
    const [live, stored, old] = await Promise.all([
      bridge.rpc(profile, 'session.list', { limit: 200 }), bridge.rpc(profile, 'session.list', { scope: 'stored', limit: 200 }),
      client.runtime('/api/sessions', { profile }),
    ]);
    if (!Array.isArray(live.sessions) || !Array.isArray(stored.sessions) || !Array.isArray(old.data)) {
      throw new HermesError(502, 'Hermes returned invalid conversation history.', 'HERMES_PROTOCOL_ERROR');
    }
    const rows = new Map();
    for (const row of [...stored.sessions, ...live.sessions]) {
      const sid = String(row.session_id || row.resolved_id || row.id || '');
      if (!sid || sid.startsWith('cron_') || ['cron', 'subagent'].includes(row.source) || exchanges?.isRelaySession(profile, sid)) continue;
      const id = hermesNativeSessionKey(profile, sid);
      rows.set(id, { id, agentId: profile, title: row.title || 'New conversation', createdAt: iso(row.started_at), lastMessageSnippet: '', transport: 'canonical' });
    }
    // Keep pre-migration API conversations accessible through their original
    // HTTP owner. Never reinterpret their IDs as canonical local sessions.
    for (const row of old.data.filter(row => !row.source || row.source === 'api')) {
      const sid = String(row.id || '');
      if (!sid || sid.startsWith('cron_') || row.source === 'cron' || exchanges?.isRelaySession(profile, sid)) continue;
      const id = hermesSessionKey(profile, row.id);
      rows.set(id, { id, agentId: profile, title: row.title || 'API conversation', createdAt: iso(row.started_at), lastMessageSnippet: row.preview || '', transport: 'api', readOnly: true });
    }
    const main = journal.mainChat(profile);
    // A bound Main session that is not live may be stored-but-unrestorable
    // (e.g. its stored policy has no usable model). Verify it by resuming:
    // a live Main needs no check, but a stored-only one must prove it can
    // still be restored, otherwise Main stays bound to a dead session and
    // ensureMain re-adopts it from the stored list on every load.
    const liveIds = new Set((live.sessions || []).map(row => {
      const sid = String(row.session_id || row.resolved_id || row.id || '');
      return sid ? hermesNativeSessionKey(profile, sid) : '';
    }).filter(Boolean));
    if (main && !liveIds.has(main)) {
      try {
        const snapshot = await rpc(parseHermesSessionKey(main), 'session.resume');
        if (!rows.has(main)) {
          rows.set(main, { id: main, agentId: profile, title: 'Main chat', createdAt: iso(snapshot.started_at), lastMessageSnippet: '', transport: 'canonical' });
        }
      } catch (err) {
        // Hermes refusing the bound Main session (409, e.g. storage_unavailable)
        // must not take the whole session list down, and must not leave Main
        // bound to a session that can never be restored. Drop the dead
        // binding (and its row, so ensureMain does not re-adopt it) so the
        // next ensureMain creates a fresh Main chat with the current profile
        // model. Other failures (gateway unreachable, etc.) still throw: the
        // session may be fine and the binding must be kept.
        if (err?.status === 409 || err?.code === 'storage_unavailable') {
          await journal.clearMainChat(profile).catch(() => undefined);
          rows.delete(main);
        } else {
          throw err;
        }
      }
    }
    return [...rows.values()].map(row => ({ ...row, isMain: row.id === main, ...(row.id === main ? { title: 'Main chat' } : {}) }))
      .sort((a, b) => Number(b.isMain) - Number(a.isMain) || b.createdAt.localeCompare(a.createdAt));
  };
  const ensureMain = profile => {
    if (mainCreations.has(profile)) return mainCreations.get(profile);
    const work = (async () => {
      if (journal.mainChat(profile)) return journal.mainChat(profile);
      // Adopt an existing conversation once, preserving its history. New bots
      // use a deterministic native creation request so retries cannot mint duplicates.
      const existing = (await sessions(profile)).find(row => row.transport === 'canonical');
      let key = existing?.id;
      if (key) {
        // Never adopt a stored session Hermes can no longer restore; adopting
        // it just re-binds Main to the same dead session the recovery above
        // dropped. A refusal here falls through to a fresh creation.
        try {
          await rpc(parseHermesSessionKey(key), 'session.resume');
        } catch (err) {
          if (err?.status === 409 || err?.code === 'storage_unavailable') key = undefined;
          else throw err;
        }
      }
      key = key || hermesNativeSessionKey(profile, (await bridge.rpc(profile, 'session.create', {
        // A fresh idempotency key per creation: the old fixed
        // 'hob-main-chat-v1' replays the FIRST session ever created under it,
        // so after that session becomes unrestorable every Main recovery
        // re-binds the same dead session instead of minting a new one.
        // Concurrent duplicate creation is already prevented by the
        // mainCreations in-flight cache above, and a bound Main is never
        // re-created (journal.mainChat is checked first).
        request_id: `hob-main-chat-${randomUUID()}`, source: 'gui', follow_profile_config: true,
      }).catch(err => { console.error('[hermes] Main session creation failed', { profile, status: err?.status, code: err?.code, message: err?.message }); throw err; })).session_id);
      await journal.bindMainChat(profile, key);
      return key;
    })();
    mainCreations.set(profile, work);
    work.finally(() => { if (mainCreations.get(profile) === work) mainCreations.delete(profile); }).catch(() => undefined);
    return work;
  };
  const onEvent = ({ profile, event }) => {
    if (['approval.request', 'clarify.request', 'message.complete', 'session.info'].includes(event?.type)) {
      if (event.session_id && ['approval.request', 'clarify.request'].includes(event.type)) {
        try { observed.add(hermesNativeSessionKey(profile, event.session_id)); } catch { /* Ignore an invalid upstream scope. */ }
      }
      if (event?.type === 'message.complete' || event?.type === 'session.info') {
        const sid = String(event.session_id || '');
        if (sid.startsWith('cron_') || event.payload?.source === 'cron') {
          void scanCron(profile);
        }
      }
      client.emit('event', { event: 'sessions.changed', payload: { profile } });
    }
  };
  bridge.on('event', onEvent);

  const route = async (req, res, url, { json, body, startEvents, sendEvent, required }) => {
    const method = req.method;
    const profile = hermesProfile(req.headers['x-hob-profile'] ?? (req.method === 'GET' && url.pathname.endsWith('/uploads') ? url.searchParams.get('profile') : null) ?? 'default');
    if (url.pathname === '/api/sessions' && method === 'GET') {
      try {
        await scanCron(profile);
        await ensureMain(profile);
      } catch (err) {
        // If profile has no model configured or Hermes rejects session creation,
        // gracefully return existing sessions or empty list without throwing 409 Conflict
        console.error('[hermes] Main session setup failed on list', { profile, status: err?.status, code: err?.code, message: err?.message });
      }
      json(res, 200, await sessions(profile));
      return true;
    }
    if (url.pathname === '/api/sessions' && method === 'POST') {
      const input = await body(req);
      await ensureMain(profile);
      if (input.agentId && input.agentId !== profile) throw new HermesError(400, 'The selected bot does not match this conversation.', 'INVALID_PROFILE');
      const title = required(input.title || 'New conversation', 'title', 500);
      await ensureMain(profile);
      const created = await bridge.rpc(profile, 'session.create', { request_id: randomUUID(), source: 'gui', follow_profile_config: true });
      const id = hermesNativeSessionKey(profile, created.session_id);
      observed.add(id);
      let warning;
      // Generic titles stay unset so native first-turn title generation can
      // name the chat. Native title-as-identity creation is never used here.
      if (!/^new conversation$/i.test(title)) {
        try { await rpc({ profile, sessionId: created.session_id }, 'session.mutate', {
          request_id: randomUUID(), expected_revision: created.revision, operation: 'rename', payload: { title } }); }
        catch { warning = 'Conversation created, but its title was not saved. The conversation remains available.'; }
      }
      json(res, 201, { id, agentId: profile, title: warning ? 'New conversation' : title, createdAt: new Date().toISOString(), lastMessageSnippet: '', transport: 'canonical', ...(warning ? { warning } : {}) }); return true;
    }
    if (url.pathname === '/api/tasks' && method === 'GET') {
      await reconcile(profile);
      const items = (await sessions(profile)).map(session => {
        const run = journal.get(session.id);
        return { id: session.id, title: session.title, timestamp: session.createdAt, subtitle: session.lastMessageSnippet,
          status: !run ? 'pending' : ['admitting', 'unknown', 'unavailable'].includes(run.status) ? 'unknown'
            : TERMINAL_RUNS.has(run.status) ? run.status : 'in_progress' };
      });
      json(res, 200, url.searchParams.get('format') === 'timeline' ? await hermesActivityFeed(client, profile, items, team) : items); return true;
    }
    if (url.pathname === '/api/agent' && method === 'GET') {
      const agent = await httpChat.agentProfile(profile);
      json(res, 200, { ...agent, status: (await route.readiness(profile)).ready ? 'connected' : 'disconnected' }); return true;
    }
    if (url.pathname === '/api/stats' && method === 'GET') {
      const start = performance.now();
      const history = await client.runtime('/api/sessions', { profile });
      if (!Array.isArray(history.data)) throw new HermesError(502, 'Hermes returned invalid usage history.', 'HERMES_PROTOCOL_ERROR');
      json(res, 200, { tokensUsed: history.data.reduce((total, row) => total + (Number(row.input_tokens) || 0) + (Number(row.output_tokens) || 0), 0),
        maxTokens: 0, memoryUsageMb: Math.round(process.memoryUsage().rss / 1024 / 1024), latencyMs: Math.round(performance.now() - start),
        activeProcesses: journal.list(profile).filter(run => !TERMINAL_RUNS.has(run.status)).length }); return true;
    }
    if (url.pathname === '/api/security/approvals' && method === 'GET') {
      await reconcile(profile);
      const native = [...prompts.entries()].filter(([, item]) => item.owner.profile === profile && item.prompt.kind === 'approval')
        .map(([id, { prompt }]) => ({ id, type: 'command', description: prompt.description || 'Hermes requests approval.',
          commandSnippet: prompt.command || '', riskLevel: 'medium', requestedAt: '', status: 'pending' }));
      json(res, 200, [...native, ...await httpChat.pendingApprovals(profile)]); return true;
    }
    const approvalMatch = /^\/api\/security\/approvals\/(native-[a-f0-9]{64})$/.exec(url.pathname);
    if (approvalMatch && method === 'POST') {
      await reconcile(profile);
      const item = prompts.get(approvalMatch[1]);
      if (!item || item.owner.profile !== profile || item.prompt.kind !== 'approval') throw new HermesError(409, 'This approval is no longer pending.', 'APPROVAL_NOT_PENDING');
      const input = await body(req);
      const choice = { approved: 'once', rejected: 'deny' }[input.decision];
      if (!choice) throw new HermesError(400, 'Choose approve once or reject.', 'INVALID_REQUEST');
      json(res, 200, await rpc(item.owner, 'approval.respond', { prompt_id: item.prompt.prompt_id,
        execution_generation: item.prompt.execution_generation, choice }));
      await refresh(item.key); return true;
    }
    const deletion = /^\/api\/sessions\/([^/]+)$/.exec(url.pathname);
    if (deletion && method === 'DELETE') {
      const key = decodeURIComponent(deletion[1]), owner = parseHermesSessionKey(key);
      if (owner.profile !== profile || owner.transport !== 'canonical') throw new HermesError(400, 'Choose a current conversation belonging to this bot.', 'INVALID_PROFILE');
      if (key === await ensureMain(profile)) throw new HermesError(409, 'The Main chat cannot be deleted.', 'MAIN_CHAT_PROTECTED');
      const current = await refresh(key);
      if (current.snapshot.pending.length) throw new HermesError(409, 'Stop this conversation before deleting it.', 'RUN_ACTIVE');
      await rpc(owner, 'session.mutate', { request_id: randomUUID(), expected_revision: current.snapshot.revision, operation: 'delete', payload: {} });
      observed.delete(key);
      json(res, 200, { deleted: true }); return true;
    }
    const match = /^\/api\/sessions\/([^/]+)\/(messages|turns|uploads|attachments|steer|abort|run|recover|resolve-unknown|clarify|title)$/.exec(url.pathname);
    if (!match) return false;
    const key = decodeURIComponent(match[1]);
    const owner = parseHermesSessionKey(key);
    if (method === 'DELETE' && key === journal.mainChat(owner.profile)) throw new HermesError(409, 'The Main chat cannot be deleted or cleared.', 'MAIN_CHAT_PROTECTED');
    if (owner.transport !== 'canonical') {
      if (match[2] === 'turns' && method === 'POST') throw new HermesError(409,
        'This older API conversation is read-only. Start a new conversation for interactive Hermes chat.', 'LEGACY_SESSION_READ_ONLY');
      return false;
    }
    if (match[2] === 'uploads') {
      if (owner.profile !== profile) throw new HermesError(400, 'Select the conversation owner.', 'INVALID_PROFILE');
      if (!url.searchParams.has('id')) { await client.credentialBinding(profile); await rpc(owner, 'session.resume'); }
      await uploads({ req, res, url, owner, key, body, json });
      return true;
    }
    if (match[2] === 'steer' && method === 'POST') {
      if (owner.profile !== profile) throw new HermesError(400, 'Choose a conversation belonging to the selected bot.', 'INVALID_PROFILE');
      const input = await body(req);
      const selected = attachments.resolve(key, input.attachments);
      const images = await attachments.stage(owner, selected.images, workspaceRoot);
      const content = [required(input.content, 'content', 100000), ...selected.references,
        ...images.map(image => `Attached image: ${JSON.stringify(image.path)}`)].join('\n\n');
      if (content.length > 100000) throw new HermesError(400, 'The correction is too long.', 'INVALID_REQUEST');
      const current = await refresh(key);
      if (!current.run || !['running', 'waiting_for_approval'].includes(current.run.status)) throw new HermesError(409, 'The active turn has finished. Send your message again.', 'RUN_NOT_ACTIVE');
      if (input.expectedRunId && input.expectedRunId !== current.run.runId) throw new HermesError(409, 'The active turn changed. Send your message again.', 'RUN_REVISION_CHANGED');
      const question = current.snapshot.prompts.find(prompt => prompt.kind === 'clarify');
      if (question) {
        await rpc(owner, 'clarify.respond', { prompt_id: question.prompt_id, execution_generation: question.execution_generation, answer: content });
        json(res, 200, { accepted: true, runId: current.run.runId }); return true;
      }
      const result = await rpc(owner, 'session.steer', { text: content, execution_generation: current.generation });
      if (result.status !== 'queued' || result.execution_generation !== current.generation) throw new HermesError(409, 'Hermes did not accept the correction. Your message was not queued.', 'STEER_REJECTED');
      json(res, 200, { accepted: true, runId: current.run.runId }); return true;
    }
    if (match[2] === 'title' && ['GET', 'POST'].includes(method)) {
      if (method === 'POST' && key === journal.mainChat(owner.profile)) throw new HermesError(409, 'The Main chat keeps its permanent identity.', 'MAIN_CHAT_PROTECTED');
      if (owner.profile !== profile) throw new HermesError(400, 'Choose a conversation belonging to the selected bot.', 'INVALID_PROFILE');
      if (method === 'GET') {
        const { snapshot } = await refresh(key);
        json(res, 200, { title: snapshot.title || '', revision: snapshot.revision }); return true;
      }
      const value = await body(req);
      if (Object.keys(value).some(field => !['title', 'revision', 'requestId'].includes(field)) || typeof value.title !== 'string' || !value.title.trim() || value.title.length > 500
        || !Number.isSafeInteger(value.revision) || value.revision < 1 || !/^[a-zA-Z0-9_-]{16,128}$/.test(value.requestId || '')) throw new HermesError(400, 'Review the current title before renaming this conversation.', 'INVALID_REQUEST');
      await rpc(owner, 'session.mutate', { request_id: value.requestId, expected_revision: value.revision, operation: 'rename', payload: { title: value.title.trim() } });
      const { snapshot } = await refresh(key);
      if (snapshot.title !== value.title.trim()) throw new HermesError(409, 'Hermes did not confirm the new title. Refresh before retrying.', 'TITLE_NOT_CONFIRMED');
      json(res, 200, { title: snapshot.title, revision: snapshot.revision }); return true;
    }
    if (match[2] === 'messages' && method === 'GET') {
      const { snapshot } = await refresh(key);
      json(res, 200, snapshot.messages.map((message, index) => ({ ...message, displayContent: chatMessageText(message), displayIndex: index }))
        .filter(message => message.displayContent !== null && ['user', 'assistant', 'system'].includes(message.role)
        && !exchanges?.isRelayNotification(owner.profile, messageContentText(message.content)))
        .map(message => ({ id: String(message.row_id ?? message.id ?? `${owner.sessionId}-${message.displayIndex}`), role: message.role,
          content: message.displayContent, timestamp: iso(message.timestamp), status: 'complete',
          profile: owner.profile,
          kind: isCompactionSummary(message.displayContent) ? 'compaction_summary'
            : isSlashCommandTurn(message.role, message.displayContent) ? 'slash_command'
            : message.display_kind }))); return true;
    }
    if (match[2] === 'run' && method === 'GET') { json(res, 200, { run: (await refresh(key)).run }); return true; }
    if (match[2] === 'attachments' && method === 'POST') {
      if (owner.profile !== profile) throw new HermesError(400, 'The conversation belongs to another selected bot.', 'INVALID_PROFILE');
      json(res, 201, await attachments.upload(owner, key, await body(req, { maxBytes: 105 * 1024 * 1024 }))); return true;
    }
    if (match[2] === 'recover' && method === 'POST') {
      // There is no public lookup of a completed admission by submission ID.
      // Observe pending receipts, but do not invent retention/identity authority
      // for replay when a native acceptance response was lost.
      await refresh(key);
      throw new HermesError(409, 'Native admission recovery is observational. Refresh history; the original input will not be resent.', 'RECOVERY_UNAVAILABLE');
    }
    if (['abort', 'resolve-unknown', 'clarify'].includes(match[2]) && method === 'POST') {
      const input = await body(req);
      const current = await refresh(key);
      if (!current.run) throw new HermesError(409, 'No active native admission belongs to this conversation.', 'RUN_NOT_AVAILABLE');
      if (match[2] === 'abort') {
        if (!input.expectedRunId || input.expectedRunId !== current.run.runId || !['queued', 'running', 'waiting_for_approval', 'stopping'].includes(current.run.status)) throw new HermesError(409, 'The run changed. Refresh before stopping it.', 'RUN_REVISION_CHANGED');
        await (current.run.status === 'queued'
          ? await rpc(owner, 'prompt.cancel', { admission_id: current.run.runId })
          : await rpc(owner, 'session.interrupt', { execution_generation: current.generation }));
        json(res, 200, { accepted: true }); return true;
      }
      if (input.expectedRevision !== current.run.revision) throw new HermesError(409, 'The run changed. Refresh its current controls.', 'RUN_REVISION_CHANGED');
      if (match[2] === 'resolve-unknown') {
        if (input.confirmReviewed !== true || !current.run.canResolveUnknown) throw new HermesError(400, 'Review possible side effects and explicitly confirm unknown-work resolution.', 'CONFIRMATION_REQUIRED');
        await rpc(owner, 'prompt.resolve_unknown', { admission_id: current.run.runId, execution_generation: current.generation });
        json(res, 200, { run: (await refresh(key)).run }); return true;
      }
      const item = prompts.get(input.promptId);
      if (!item || item.key !== key || item.prompt.kind !== 'clarify' || typeof input.answer !== 'string' || !input.answer.trim() || input.answer.length > 16384) {
        throw new HermesError(409, 'That question is no longer pending or its answer is invalid.', 'QUESTION_NOT_PENDING');
      }
      json(res, 200, await rpc(owner, 'clarify.respond', { prompt_id: item.prompt.prompt_id,
        execution_generation: item.prompt.execution_generation, answer: input.answer })); return true;
    }
    if (match[2] !== 'turns' || method !== 'POST') return false;
    const input = await body(req);
    const selected = attachments.resolve(key, input.attachments);
    const images = await attachments.stage(owner, selected.images, workspaceRoot);
    const prompt = input.content || (input.attachments?.length ? 'Please review the attached files.' : '');
    const content = [required(prompt, 'content', 100000), ...selected.references].join('\n\n');
    if (content.length > 100000) throw new HermesError(400, 'The prompt and file references are too long.', 'INVALID_REQUEST');
    const before = await refresh(key);
    if (before.snapshot.pending.length) throw new HermesError(409, 'This conversation has active or unknown work. Review its status before submitting again.', 'RUN_ACTIVE');
    const run = await journal.reserve(key, { input: content, requestKey: input.idempotencyKey ?? randomUUID(),
      credentialBinding: await client.credentialBinding(owner.profile), ...(images.length ? { attachments: images } : {}) });
    const queue = [];
    const firstToken = telemetry?.start(owner.profile, 'turn.first_token');
    let bytes = 0, wake, disconnected = false, accepted, heartbeat;
    const observer = frame => {
      if (frame.profile !== owner.profile) return;
      if (frame.event?.type === 'gateway.disconnected') disconnected = true;
      else if (frame.event?.session_id === owner.sessionId && ACTIVITY_EVENTS.has(frame.event.type)) {
        const size = Buffer.byteLength(JSON.stringify(frame.event));
        if (queue.length >= 4096 || bytes + size > 1024 * 1024) disconnected = true;
        else { bytes += size; queue.push(frame.event); }
      }
      wake?.();
    };
    bridge.on('event', observer);
    const closed = () => { disconnected = true; wake?.(); };
    res.once('close', closed);
    try {
      accepted = await admit(owner, key, run, content);
      if (res.destroyed) return true;
      startEvents(res); sendEvent(res, 'accepted', { runId: accepted.admission_id, sessionId: key });
      sendEvent(res, 'activity', { label: 'Working…', phase: 'working' });
      heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n'); }, 15000);
      heartbeat.unref();
      let completedText, lastCheck = 0, currentPhase = 'working', lastActivityLabel = 'Working…';
      while (!res.destroyed) {
        while (queue.length) {
          const event = queue.shift(); bytes -= Buffer.byteLength(JSON.stringify(event));
          if (event.type === 'session.replay_gap') { disconnected = true; break; }
          if (event.admission_id && event.admission_id !== accepted.admission_id) continue;
          if (event.type === 'message.delta' && typeof event.payload?.text === 'string') {
            if (event.payload.text) firstToken?.('ok', { runId: accepted.admission_id });
            if (currentPhase !== 'writing') {
              currentPhase = 'writing';
              sendEvent(res, 'activity', { label: 'Writing reply…', phase: 'writing' });
            }
            sendEvent(res, 'delta', { text: event.payload.text });
          } else if (event.type === 'message.complete') {
            completedText = event.payload?.text; lastCheck = 0;
          } else {
            const activity = describeActivity(event);
            if (activity && activity.label !== lastActivityLabel) {
              lastActivityLabel = activity.label;
              currentPhase = activity.phase || currentPhase;
              sendEvent(res, 'activity', activity);
            }
          }
        }
        if (disconnected) {
          sendEvent(res, 'error', { code: 'STREAM_DISCONNECTED', message: 'Connection interrupted. Hermes may still be working; refresh conversation status before resending.' }); break;
        }
        if (Date.now() - lastCheck >= 1000) {
          const state = await refresh(key); lastCheck = Date.now();
          if (state.record?.requestKey !== run.requestKey) throw new HermesError(409, 'A newer turn replaced this observer.', 'RUN_REVISION_CHANGED');
          if (TERMINAL_RUNS.has(state.record.status)) {
            if (state.record.status === 'completed') {
              const final = state.receipt?.result?.final_response ?? completedText;
              if (typeof final !== 'string') throw new HermesError(502, 'The completed native result is unavailable. Refresh history.', 'HERMES_PROTOCOL_ERROR');
              sendEvent(res, 'done', { message: { id: accepted.admission_id, role: 'assistant', content: final,
                timestamp: new Date().toISOString(), status: 'complete', profile: owner.profile } });
            } else {
              const reason = failureReason(state.receipt);
              sendEvent(res, 'error', { message: reason
                ? `Hermes did not complete this turn (${state.record.status}): ${reason}`
                : `Hermes did not complete this turn (${state.record.status}). Review its history before retrying.` });
            }
            break;
          }
          if (state.record.status === 'unknown') { sendEvent(res, 'error', { message: 'Turn outcome is unknown. Review history and possible side effects before resolving it.' }); break; }
        }
        await new Promise(resolve => {
          const timer = setTimeout(done, 250);
          function done() { clearTimeout(timer); wake = undefined; resolve(); }
          wake = done;
        });
      }
    } catch (error) {
      if (!res.headersSent) throw error;
      sendEvent(res, 'error', { code: 'STREAM_DISCONNECTED', message: 'Turn observation failed. Work may still be running; refresh its status.' });
    } finally {
      clearInterval(heartbeat);
      bridge.off('event', observer); res.off('close', closed);
      if (res.headersSent) res.end();
      client.emit('event', { event: 'sessions.changed', payload: { sessionKey: key } });
    }
    return true;
  };
  route.reconcile = () => reconcile();
  route.submitDirective = async (key, content) => {
    const owner = parseHermesSessionKey(key);
    if (owner.transport !== 'canonical' || typeof content !== 'string' || !content.trim() || content.length > 100000) throw new HermesError(400, 'Invalid native goal continuation.', 'INVALID_REQUEST');
    const before = await refresh(key);
    if (before.snapshot.pending.length) throw new HermesError(409, 'This conversation already has active or unknown work. Refresh its status.', 'RUN_ACTIVE');
    const run = await journal.reserve(key, { input: content, requestKey: randomUUID(), credentialBinding: await client.credentialBinding(owner.profile) });
    return admit(owner, key, run, content);
  };
  route.watch = key => { if (parseHermesSessionKey(key).transport === 'canonical') observed.add(key); };
  route.readiness = async profile => {
    try {
      const name = hermesProfile(profile);
      const [runtime, http] = await Promise.all([bridge.rpc(name, 'runtime.describe'), client.getProfileStatus(name)]);
      const compatible = ['durable-admission-v1', 'event-replay-v1', 'local-cli-create-v1'].every(capability => runtime.capabilities?.includes(capability));
      return { ready: http.ready && compatible, status: !compatible ? 'session_protocol_incompatible' : http.ready ? 'started' : 'profile_initializing' };
    } catch { return { ready: false, status: 'session_unavailable' }; }
  };
  route.close = () => bridge.off('event', onEvent);
  return route;
}
