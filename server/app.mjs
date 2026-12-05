import { hobEnv } from './hob-config.mjs';
import { createArtifactPublisher, resultFileReferences } from './hermes-artifacts.mjs';
import http from 'node:http';
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHermesRoutes } from './hermes-routes.mjs';
import { createHermesChatRoutes } from './hermes-chat.mjs';
import { createHermesCanonicalChatRoutes } from './hermes-canonical-chat.mjs';
import { createHermesWorkspaceRoutes } from './hermes-workspace.mjs';
import { createHermesSetupRoutes } from './hermes-setup.mjs';
import { createHermesGroups } from './hermes-groups.mjs';
import { createHermesMcpOAuth } from './hermes-mcp-oauth.mjs';
import { createHermesBotRelay } from './hermes-bot-relay.mjs';
import { HobTeamOrchestrator } from './hob-team-orchestrator.mjs';
import { HermesExchanges } from './hermes-exchanges.mjs';
import { createHermesCronDelivery } from './hermes-cron-delivery.mjs';
import { createHermesTeamRoutes } from './hermes-team-routes.mjs';
import { createBrowserRoutes } from './browser-routes.mjs';
import { createAgentComputerRoutes } from './agent-computer-routes.mjs';
import { nativePortalFromEnv } from './native-portal.mjs';
import { MobileDevices } from './mobile-devices.mjs';

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const SESSION_LIFETIME = 30 * 86400_000;
const SESSION_RENEW_WINDOW = 7 * 86400_000;
const MAX_BODY = 2 * 1024 * 1024;
const PROFILE_FILES = new Set(['SOUL.md', 'MEMORY.md', 'IDENTITY.md', 'USER.md', 'AGENTS.md', 'TOOLS.md', 'HEARTBEAT.md']);
const MEDIA = /\.(png|jpe?g|gif|webp|svg|avif|mp4|webm|mov|mp3|wav|ogg|m4a|flac)$/i;
const EXPOSED_EVENTS = /^(team\.changed|bot\.exchange|chat|agent|session\.|sessions\.changed|cron|exec\.approval\.|plugin\.approval\.|openclaw\.approval\.|question\.|health|models\.snapshot)/;
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon', '.woff2': 'font/woff2' };
export const SETTINGS_RPC_METHODS = new Set([
  'models.list', 'models.authStatus', 'models.authLogin', 'models.authSetApiKey', 'models.authLogout', 'models.authRefresh', 'models.authOrderSet', 'models.probe',
  'channels.status', 'channels.start', 'channels.stop', 'channels.logout', 'channels.pairing.list', 'channels.pairing.approve', 'channels.pairing.dismiss',
  'web.login.start', 'web.login.wait', 'plugins.list', 'plugins.search', 'plugins.inspect', 'plugins.install', 'plugins.setEnabled', 'plugins.uninstall', 'plugins.refresh', 'plugins.reload', 'plugins.credentials.inspect',
  'skills.status', 'skills.update', 'wizard.start', 'wizard.next', 'wizard.cancel', 'wizard.status',
  'skills.proposals.list', 'skills.proposals.inspect', 'skills.proposals.evaluate', 'skills.proposals.apply', 'skills.proposals.reject', 'skills.workshop.read',
  'secrets.reload', 'secrets.store.list', 'secrets.store.set', 'secrets.store.delete', 'config.schema.lookup', 'exec.approvals.get', 'exec.approvals.set', 'cron.status', 'cron.runs', 'approval.history', 'health',
]);
export function messageText(message) {
  if (typeof message?.content === 'string') return message.content;
  if (Array.isArray(message?.content)) return message.content.filter(p => p.type === 'text').map(p => p.text || '').join('\n');
  return message?.text || '';
}
function presentMessage(message, index = 0) {
  return { id: message.id || message.entryId || `message-${index}`, role: message.role || 'assistant', content: messageText(message), timestamp: message.timestamp ? new Date(message.timestamp).toISOString() : '', status: 'complete' };
}
function presentSession(session) {
  return { id: session.key, title: session.displayName || session.label || session.derivedTitle || session.key, createdAt: session.createdAt || session.updatedAt ? new Date(session.createdAt || session.updatedAt).toISOString() : '', agentId: session.agentId || session.key?.split(':')[1] || 'main', lastMessageSnippet: session.lastMessagePreview || '' };
}
function safeEquals(a, b) {
  const left = createHash('sha256').update(String(a)).digest();
  const right = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(left, right);
}
function json(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(value));
}
async function body(req, { maxBytes = MAX_BODY } = {}) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HttpError(415, 'Send application/json.');
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, `Request exceeds ${maxBytes / 1024 / 1024} MB.`);
    chunks.push(chunk);
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error();
    return value;
  } catch { throw new HttpError(400, 'A JSON object is required.'); }
}
function required(value, label, max = 4096) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new HttpError(400, `${label} is required (maximum ${max} characters).`);
  return value;
}
function sendEvent(res, event, data) {
  if (res.destroyed || res.writableEnded) return;
  if (res.writableLength > 1024 * 1024) { res.destroy(); return; }
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}
function startEvents(res) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', 'Connection': 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders();
}
async function browserImage(stateDir, filename) {
  const root = await realpath(path.join(stateDir, 'media', 'browser'));
  const resolved = await realpath(filename);
  if (path.dirname(resolved) !== root || !/\.(png|jpe?g)$/i.test(resolved)) throw new HttpError(502, 'Browser returned an unsafe screenshot path.');
  const rootHandle = await open(root, constants.O_RDONLY | (constants.O_DIRECTORY || 0) | (constants.O_NOFOLLOW || 0));
  let handle;
  try {
    const currentRoot = await realpath(process.platform === 'linux' ? `/proc/self/fd/${rootHandle.fd}` : root);
    if (currentRoot !== root) throw new HttpError(502, 'Browser media directory changed before the screenshot could be read.');
    // Linux resolves relative to the pinned directory, so renaming/replacing the
    // directory or final filename cannot redirect the read after validation.
    const pinnedPath = process.platform === 'linux' ? `/proc/self/fd/${rootHandle.fd}/${path.basename(resolved)}` : resolved;
    handle = await open(pinnedPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
    const info = await handle.stat();
    const expected = await stat(resolved);
    if (!info.isFile() || info.nlink !== 1 || info.dev !== expected.dev || info.ino !== expected.ino) throw new HttpError(502, 'Screenshot changed before it could be read.');
    const max = 10 * 1024 * 1024;
    if (info.size > max) throw new HttpError(413, 'Screenshot is too large.');
    const bytes = Buffer.alloc(info.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = await handle.read(bytes, count, bytes.length - count, count);
      if (!read.bytesRead) break;
      count += read.bytesRead;
    }
    if (count > info.size) throw new HttpError(502, 'Screenshot changed while it was being read.');
    return `data:image/${/\.png$/i.test(resolved) ? 'png' : 'jpeg'};base64,${bytes.subarray(0, count).toString('base64')}`;
  } finally { await handle?.close(); await rootHandle.close(); }
}

export function createApp({ gateway, hermes = gateway?.kind === 'hermes' ? gateway : undefined, bots, browser, runJournal, nativeSessions, exchanges, telemetry, team, teamArtifacts, password = hobEnv().HOB_PASSWORD, accessToken = hobEnv().HOB_ACCESS_TOKEN, sessionSecret = hobEnv().HOB_SESSION_SECRET, publicUrl = hobEnv().HOB_PUBLIC_URL, secureCookies = hobEnv().HOB_SECURE_COOKIES === 'true', stateDir = process.env.OPENCLAW_STATE_DIR, viewerTicketTtlMs, sessionNow = Date.now, staticDir = fileURLToPath(new URL('../web/dist', import.meta.url)) }) {
  // Production supplies the durable store. Embedded/test hosts must still share
  // one correlation owner across relay, transcript filtering, and bookkeeping.
  if (!exchanges && hermes && bots) exchanges = new HermesExchanges();
  const configured = Boolean(password || accessToken);
  const secret = sessionSecret || createHash('sha256').update(`hob-session:${password || accessToken || randomBytes(32).toString('hex')}`).digest();
  const fingerprint = createHash('sha256').update(`${password || ''}:${accessToken || ''}`).digest('base64url');
  const mobile = new MobileDevices({ stateDir: process.env.HOB_STATE_DIR || stateDir, fingerprint, now: sessionNow });
  const bootstrapTickets = new Map();
  const publicationAttempts = new Set();
  const memory = team && bots?.roster ? new HobTeamOrchestrator({ stateDir: process.env.HOB_STATE_DIR || stateDir, team, roster: () => bots.roster(), exchanges, artifacts: teamArtifacts, notify: frame => gateway.emit?.('event', frame) }) : null;
  const notifyCompleted = value => {
    try { memory?.observeTurn(value); } catch { console.warn('[hob] A private work-log entry could not be recorded.'); }
    try { mobile.completed(value); } catch { console.warn('[hob] A mobile notification could not be queued.'); }
    const identity = `${value.profile}:${value.admissionId}`;
    if (artifacts && value.output && !publicationAttempts.has(identity)) {
      publicationAttempts.add(identity);
      if (publicationAttempts.size > 2000) publicationAttempts.delete(publicationAttempts.values().next().value);
      for (const source of resultFileReferences(value.output).slice(0, 20)) {
        void artifacts.publish(value.profile, source, value.admissionId).catch(() => console.warn('[hob] A result could not be published to Library; its original file was preserved.'));
      }
    }
  };
  if (nativeSessions && !runJournal) throw new Error('Native chat requires a durable admission journal.');
  const hermesGroups = hermes && nativeSessions ? createHermesGroups({ client: hermes, bridge: nativeSessions, bots, home: process.env.HERMES_HOME }) : null;
  // Agent-written media lives beside the Hermes profile, in its workspace, or
  // in HOB's managed-browser capture directory. The media route reads only
  // those roots after realpath validation.
  const hermesMediaState = process.env.HOB_STATE_DIR || stateDir;
  const artifacts = hermes && process.env.HERMES_HOME && hermesMediaState ? createArtifactPublisher({
    telemetry,
    home: process.env.HERMES_HOME,
    workspaceRoot: process.env.HOB_WORKSPACE_ROOT || path.join(process.env.HERMES_HOME, 'workspaces'),
    stateDir: hermesMediaState, authorize: profile => hermes.credentialBinding(profile),
  }) : null;
  const hermesRoutes = hermes ? createHermesRoutes(hermes, bots, {
    ...(hermesGroups ? { removeBot: hermesGroups.removeBot } : {}),
    home: process.env.HERMES_HOME,
    workspaces: process.env.HOB_WORKSPACE_ROOT,
    stateDir: hermesMediaState,
  }) : null;
  const mcpOAuth = hermes ? createHermesMcpOAuth(hermes, { publicUrl }) : null;
  const hermesSetup = hermes ? createHermesSetupRoutes(hermes, { mcpOAuth }) : null;
  const hermesWorkspace = hermes ? createHermesWorkspaceRoutes({ bots, client: hermes, bridge: nativeSessions,
    submitAutomation: (key, content) => {
      if (!canonicalChat) throw new HttpError(503, 'Native goal admission is unavailable.');
      return canonicalChat.submitDirective(key, content);
    },
    workspaceRoot: process.env.HOB_WORKSPACE_ROOT || (process.env.HERMES_HOME ? path.join(process.env.HERMES_HOME, 'workspaces') : undefined), artifacts }) : null;
  const hermesChat = gateway?.kind === 'hermes' ? createHermesChatRoutes(gateway, bots, runJournal, { home: process.env.HERMES_HOME, exchanges }) : null;
  const cronDelivery = hermes && bots ? createHermesCronDelivery({
    client: gateway,
    bots,
    stateDir: process.env.HOB_STATE_DIR || stateDir,
    hermesHome: process.env.HERMES_HOME,
    onDelivered: value => notifyCompleted({ ...value, kind: 'task' }),
    autoStart: false,
  }) : null;
  const canonicalChat = nativeSessions && hermesChat ? createHermesCanonicalChatRoutes({ bridge: nativeSessions, client: gateway, journal: runJournal, httpChat: hermesChat, stateDir: hermesMediaState, workspaceRoot: process.env.HOB_WORKSPACE_ROOT || (process.env.HERMES_HOME && path.join(process.env.HERMES_HOME, 'workspaces')), attachmentSecret: secret, onApproval: value => mobile.completed({ ...value, kind: 'approval' }), onFailed: value => mobile.completed({ ...value, kind: 'failed' }), onCompleted: notifyCompleted, recoverCompleted: Boolean(artifacts), telemetry, team, cronDelivery, exchanges }) : null;
  // The relay authenticates each bot with its own relay-scoped credential, not the
  // dashboard session, so it is mounted before the `/api/*` login gate.
  const botRelay = hermes && bots ? createHermesBotRelay({ client: hermes, bots, exchanges, journal: runJournal, bridge: nativeSessions, team, teamArtifacts, memory, onWake: key => canonicalChat?.watch(key) }) : null;
  const teamRoutes = team && bots ? createHermesTeamRoutes({ team, bots, memory }) : null;
  // The managed browser is only meaningful with a bot roster to scope it to.
  const browserRoutes = browser && bots ? createBrowserRoutes({
    browser, json, body, startEvents, sendEvent,
    knownBot: name => bots.has(name),
    ...(typeof bots.configureBrowser === 'function' ? { ensureBinding: name => bots.configureBrowser(name) } : {}),
    ...(typeof bots.browserBinding === 'function' ? { bindingFor: name => bots.browserBinding(name) } : {}),
    authenticated: req => authenticated(req),
    assertOrigin: req => assertOrigin(req),
    ...(viewerTicketTtlMs ? { ticketTtlMs: viewerTicketTtlMs } : {}),
  }) : null;
  const agentComputerRoutes = hermes ? createAgentComputerRoutes({
    client: hermes,
    nativePortal: nativePortalFromEnv({ client: hermes }),
    roster: () => bots?.roster?.() || [],
    onComputerChanged: () => bots?.syncSharedNetwork?.(),
    hermesHome: process.env.HERMES_HOME,
    authenticated: req => authenticated(req),
    assertOrigin: req => assertOrigin(req),
    knownBot: name => !bots || bots.has(name),
  }) : null;
  const attempts = new Map();
  const streams = new Set();
  const sign = value => createHmac('sha256', secret).update(value).digest('base64url');
  const readCookie = req => {
    const token = req.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith('hob_session='))?.slice('hob_session='.length);
    if (!token || token.length > 1024) return null;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[1] || !safeEquals(sign(parts[0]), parts[1])) return null;
    try {
      const data = JSON.parse(Buffer.from(parts[0], 'base64url'));
      return Number.isFinite(data.exp) && data.exp > sessionNow() && data.fp === fingerprint && (!data.mobileDeviceId || mobile.active(data.mobileDeviceId)) ? data : null;
    } catch { return null; }
  };
  const authenticated = req => configured && (Boolean(readCookie(req)) || mobile.authenticate(req.headers.authorization) || (accessToken && safeEquals(req.headers.authorization || '', `Bearer ${accessToken}`)));
  const setCookie = (res, value, maxAge) => res.setHeader('Set-Cookie', `hob_session=${value}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}${secureCookies || publicUrl?.startsWith('https:') ? '; Secure' : ''}`);
  const sessionExpiry = mobileDeviceId => Math.min(sessionNow() + SESSION_LIFETIME, mobileDeviceId ? mobile.status(mobileDeviceId).expiresAt : Infinity);
  const issueCookie = (res, mobileDeviceId, exp = sessionExpiry(mobileDeviceId)) => {
    const payload = Buffer.from(JSON.stringify({ exp, fp: fingerprint, nonce: randomUUID(), ...(mobileDeviceId ? { mobileDeviceId } : {}) })).toString('base64url');
    setCookie(res, `${payload}.${sign(payload)}`, Math.max(0, Math.floor((exp - sessionNow()) / 1000)));
  };
  const renewCookie = (req, res) => {
    const session = readCookie(req);
    if (!session || session.exp - sessionNow() > SESSION_RENEW_WINDOW) return;
    const exp = sessionExpiry(session.mobileDeviceId);
    if (exp > session.exp) issueCookie(res, session.mobileDeviceId, exp);
  };
  const assertOrigin = req => {
    if (req.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site requests are refused.');
    const origin = req.headers.origin;
    if (!origin) return;
    let source;
    try { source = new URL(origin); } catch { throw new HttpError(403, 'Request origin is malformed.'); }
    // Browsers send the origin of the page they were loaded from. That is the
    // canonical HOB_PUBLIC_URL for public traffic, but the same board is also
    // legitimately opened over a LAN address or an alternate reverse-proxy
    // host, and those pages must still be able to POST. Trust the request's own
    // Host header (hostname and port only — the scheme is deliberately ignored
    // because TLS may terminate at the proxy and the socket still looks like
    // http). Genuinely foreign origins keep getting 403.
    const hostHeader = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim().toLowerCase();
    const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim();
    const hostDefaultsTo = req.socket.encrypted || forwardedProto === 'https' ? '443' : '80';
    const hostPort = hostHeader.match(/:(\d+)$/)?.[1] || hostDefaultsTo;
    const originPort = source.port || hostDefaultsTo;
    const sameHost = Boolean(hostHeader)
      && hostHeader.replace(/:\d+$/, '').replace(/^\[|\]$/g, '') === source.hostname.toLowerCase()
      && hostPort === originPort;
    const allowed = publicUrl ? new URL(publicUrl).origin : `${req.socket.encrypted ? 'https' : 'http'}://${req.headers.host}`;
    if (origin !== allowed && !sameHost) throw new HttpError(403, 'Request origin does not match hob.');
  };
  const rpc = (method, params = {}) => gateway.request(method, params);
  const startup = async profile => canonicalChat ? canonicalChat.readiness(profile || 'default') : gateway.connected
    ? typeof gateway.getStartupStatus === 'function' ? gateway.getStartupStatus() : { ready: true, status: 'started' }
    : { ready: false, status: 'disconnected' };
  const paged = async (method, field, params) => {
    const items = [];
    let snapshot;
    for (let offset = 0; ; offset += 200) {
      snapshot = await rpc(method, { ...params, limit: 200, offset });
      const page = snapshot[field] || [];
      items.push(...page);
      if (page.length < 200) return { ...snapshot, [field]: items };
    }
  };
  const sessions = async () => (await paged('sessions.list', 'sessions', { includeDerivedTitles: true, includeLastMessage: true })).sessions;
  const agent = async agentId => {
    const result = await rpc('agents.list');
    const item = result.agents?.find(a => a.id === (agentId || result.defaultId)) || result.agents?.[0];
    if (!item) throw new HttpError(404, 'No OpenClaw agent is configured.');
    // The running roster can lag a committed identity update until hot reload.
    // Read the persisted owner snapshot for the display name, rather than
    // returning a stale name or projecting the caller's unconfirmed input.
    const snapshot = await rpc('config.get');
    const configuredAgent = snapshot.valid ? snapshot.config?.agents?.entries?.[item.id] : undefined;
    return { id: item.id, name: configuredAgent?.identity?.name || configuredAgent?.name || item.identity?.name || item.name || item.id, status: gateway.connected ? 'connected' : 'disconnected', avatarUrl: item.identity?.avatarUrl || '', roleDescription: item.identity?.theme || 'OpenClaw agent', model: item.model?.primary || '', ...(item.agentRuntime?.id ? { agentRuntime: item.agentRuntime.id } : {}) };
  };
  gateway.on('event', frame => { if (EXPOSED_EVENTS.test(frame.event)) for (const res of streams) sendEvent(res, 'gateway', { event: frame.event, payload: frame.payload }); });
  gateway.on('connected', () => { for (const res of streams) sendEvent(res, 'connection', { connected: true }); });
  gateway.on('disconnected', () => { for (const res of streams) sendEvent(res, 'connection', { connected: false }); });
  const mobileEvent = ({ profile, event }) => {
    if (event?.type === 'message.complete' && event.payload?.status === 'complete' && typeof event.payload?.text === 'string' && event.payload.text.trim()) {
      notifyCompleted({ profile, sessionId: event.session_id, admissionId: event.admission_id || event.payload.admission_id });
    }
  };
  nativeSessions?.on('event', mobileEvent);

  // Baked at image build time by the Dockerfile/Compose args. It is deliberately
  // public and contains no credentials: the point is to answer "which commit is
  // actually running?" after a manual deploy, from the app itself.
  const build = {
    commit: process.env.HOB_GIT_COMMIT || 'unknown',
    ref: process.env.HOB_GIT_REF || 'unknown',
    builtAt: process.env.HOB_BUILD_TIME || 'unknown',
    startedAt: new Date().toISOString(),
    runtime: hermes ? 'hermes' : 'openclaw',
  };

  const requests = new Set();
  const serve = async (req, res) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('X-Frame-Options', 'DENY');
    try {
      const url = new URL(req.url, 'http://hob.local');
      let segments;
      try { segments = url.pathname.split('/').filter(Boolean).map(decodeURIComponent); }
      catch { throw new HttpError(400, 'Invalid URL encoding.'); }
      const route = url.pathname;
      const method = req.method;
      // Provider redirects cannot carry the dashboard's SameSite=Strict cookie.
      // Only this exact endpoint is public; the flow bridge validates an owned,
      // unexpired, single-use state and rechecks bot enrollment before delivery.
      if (mcpOAuth && route.startsWith('/api/mcp/oauth/callback/')) return await mcpOAuth.callback(req, res, url);
      if (route === '/healthz') {
        const state = typeof gateway.getServiceHealth === 'function' ? await gateway.getServiceHealth() : await startup();
        return json(res, state.ready ? 200 : 503, { ok: state.ready, gatewayConnected: gateway.connected, version: build });
      }
      if (route === '/api/version' && method === 'GET') return json(res, 200, build);
      if (route === '/api/mobile/discovery' && method === 'GET') return json(res, 200, { app: 'hob', protocol: 1, instanceId: mobile.instanceId,
        auth: 'password', configured, version: build, capabilities: { workspace: true, attachments: Boolean(canonicalChat), push: true, chunkedUploads: Boolean(canonicalChat && hermesMediaState), maxAttachmentBytes: 5 * 1024 * 1024, maxAttachments: 10 } });
      if (route === '/api/auth/status' && method === 'GET') {
        const signedIn = Boolean(authenticated(req));
        if (signedIn) renewCookie(req, res);
        return json(res, 200, { authenticated: signedIn, configured, gatewayConnected: gateway.connected });
      }
      if (method !== 'GET' && method !== 'HEAD') assertOrigin(req);
      if (['/api/auth/login', '/api/mobile/login'].includes(route) && method === 'POST') {
        if (!configured) throw new HttpError(503, 'Set HOB_PASSWORD or HOB_ACCESS_TOKEN on the server.');
        const ip = req.socket.remoteAddress;
        const now = sessionNow();
        let record = attempts.get(ip);
        if (!record || now - record.at > 60000) record = { at: now, count: 0 };
        if (record.count >= 10) throw new HttpError(429, 'Too many login attempts. Try again in a minute.');
        record.count++;
        if (attempts.size >= 10000 && !attempts.has(ip)) attempts.delete(attempts.keys().next().value);
        attempts.set(ip, record);
        const input = await body(req);
        if (!((password && safeEquals(input.password || '', password)) || (accessToken && safeEquals(input.password || input.token || '', accessToken)))) throw new HttpError(401, 'Invalid password or access token.');
        attempts.delete(ip);
        if (route === '/api/mobile/login') return json(res, 200, { authenticated: true, ...mobile.login(input.deviceName) });
        issueCookie(res);
        return json(res, 200, { authenticated: true });
      }
      if (route === '/mobile/settings-connect' && method === 'GET') {
        const nonce = randomBytes(16).toString('base64');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': "default-src 'none'; script-src 'nonce-" + nonce + "'; form-action 'self'; frame-ancestors 'none'" });
        res.end(`<!doctype html><form method="post" action="/api/mobile/bootstrap"><input type="hidden" name="ticket"></form><script nonce="${nonce}">const ticket=location.hash.slice(1);history.replaceState(null,'',location.pathname);document.forms[0].elements.ticket.value=ticket;document.forms[0].submit()</script>`); return;
      }
      if (route === '/api/mobile/bootstrap' && method === 'POST') {
        let size = 0; const chunks = [];
        for await (const chunk of req) { size += chunk.length; if (size > 1024) throw new HttpError(413, 'Invalid bootstrap request.'); chunks.push(chunk); }
        const fields = new URLSearchParams(Buffer.concat(chunks).toString());
        if ([...fields.keys()].some(key => key !== 'ticket') || fields.getAll('ticket').length !== 1) throw new HttpError(400, 'Invalid bootstrap ticket.');
        const ticket = fields.get('ticket'), entry = bootstrapTickets.get(ticket); bootstrapTickets.delete(ticket);
        if (!entry || entry.expires < sessionNow() || !mobile.active(entry.deviceId)) throw new HttpError(401, 'Reconnect the app to continue.');
        issueCookie(res, entry.deviceId);
        res.writeHead(303, { Location: entry.profile ? '/mobile/settings?profile=' + encodeURIComponent(entry.profile) : '/chat?mobile=1', 'Cache-Control': 'no-store' }); res.end(); return;
      }
      // Bot-to-bot traffic is authenticated by each bot's own Hermes listener
      // credential, so it must be admitted before the dashboard session gate.
      if (botRelay && (route === '/api/hermes/bot-relay' || route.startsWith('/api/hermes/bot-relay/'))) {
        return await botRelay(req, res, url, { json, body });
      }
      if (route.startsWith('/api/')) {
        if (!authenticated(req)) throw new HttpError(401, 'Sign in to hob.');
        renewCookie(req, res);
        if (route === '/api/hermes/team' || route.startsWith('/api/hermes/team/')) {
          if (!teamRoutes) throw new HttpError(503, 'Employee-team controls are unavailable on this server.');
          return await teamRoutes(req, res, url, { json, body });
        }
        if (route.startsWith('/api/mobile/')) {
          const deviceId = mobile.authenticate(req.headers.authorization);
          if (!deviceId) throw new HttpError(401, 'Sign in from the mobile app.');
          if (route === '/api/mobile/session' && method === 'POST') {
            for (const [key, value] of bootstrapTickets) if (value.expires < sessionNow()) bootstrapTickets.delete(key);
            if (bootstrapTickets.size >= 1000) throw new HttpError(429, 'Try reconnecting shortly.');
            const ticket = randomBytes(32).toString('base64url'); const profile = url.searchParams.get('settings');
            if (profile && !/^[a-z][a-z0-9_-]{0,63}$/.test(profile)) throw new HttpError(400, 'Invalid profile.');
            bootstrapTickets.set(ticket, { deviceId, profile, expires: sessionNow() + 60_000 });
            return json(res, 200, { ticket });
          }
          if (route === '/api/mobile/device' && method === 'GET') return json(res, 200, mobile.status(deviceId));
          if (route === '/api/mobile/device' && method === 'DELETE') { mobile.revoke(deviceId); return json(res, 200, { disconnected: true }); }
          if (route === '/api/mobile/device/preferences' && method === 'GET') return json(res, 200, mobile.preferences(deviceId));
          if (route === '/api/mobile/device/preferences' && method === 'PUT') return json(res, 200, mobile.setPreferences(deviceId, await body(req)));
          if (route === '/api/mobile/device/push' && method === 'PUT') { const input = await body(req); if (Object.keys(input).some(key => key !== 'pushToken')) throw new HttpError(400, 'Invalid device settings.'); return json(res, 200, mobile.register(deviceId, input.pushToken)); }
          if (route === '/api/mobile/device/test' && method === 'POST') return json(res, 202, mobile.test(deviceId));
          throw new HttpError(404, 'Unknown mobile operation.');
        }
        if (route === '/api/runtime' && method === 'GET') return json(res, 200, { runtime: hermes ? 'hermes' : 'openclaw' });
        // Before the Hermes catch-all: the managed browser is a Hermes-runtime
        // surface, but it is HOB's own, not a passthrough to Hermes.
        if (browserRoutes && await browserRoutes.route(req, res, url)) return;
        if (agentComputerRoutes && await agentComputerRoutes.route(req, res, url, { json, body })) return;
        if (route === '/api/hermes/exchanges' || route.startsWith('/api/hermes/exchanges/')) {
          if (!botRelay) throw new HttpError(503, 'Bot coordination is unavailable.');
          return await botRelay.dashboard(req, res, url, { json, body });
        }
        if (route.startsWith('/api/hermes/')) {
          if (!hermesRoutes) throw new HttpError(503, 'Hermes has not been connected to this server.');
          if (route === '/api/hermes/diagnostics/performance' && method === 'GET') {
            if (!telemetry) throw new HttpError(503, 'Performance diagnostics are unavailable.');
            const selected = url.searchParams.getAll('profile');
            if (selected.length > 1) throw new HttpError(400, 'Select one bot.');
            const profile = selected[0] || req.headers['x-hob-profile'] || 'default';
            await hermes.credentialBinding(profile);
            return json(res, 200, telemetry.snapshot(profile));
          }
          if (route === '/api/hermes/groups' || route.startsWith('/api/hermes/groups/')) {
            if (!hermesGroups) throw new HttpError(503, 'Hermes native group coordination is unavailable.');
            return await hermesGroups.route(req, res, url, { json, body });
          }
          if (route.startsWith('/api/hermes/setup/')) return await hermesSetup(req, res, url, { json, body });
          if (route.startsWith('/api/hermes/workspace/')) return await hermesWorkspace(req, res, url, { json, body });
          return await hermesRoutes(req, res, url, { json, body, startEvents, sendEvent });
        }
        if (route === '/api/readiness' && method === 'GET') return json(res, 200, await startup(req.headers['x-hob-profile']));
        if (route === '/api/auth/logout' && method === 'POST') { setCookie(res, '', 0); return json(res, 200, { authenticated: false }); }
        if (route === '/api/events' && method === 'GET') {
          startEvents(res); streams.add(res);
          sendEvent(res, 'connection', { connected: gateway.connected });
          const heartbeat = setInterval(() => { if (!authenticated(req)) { res.end(); return; } res.write(': heartbeat\n\n'); }, 20000);
          req.on('close', () => { clearInterval(heartbeat); streams.delete(res); });
          return;
        }
        if (canonicalChat && await canonicalChat(req, res, url, { json, body, startEvents, sendEvent, required })) return;
        if (hermesChat && await hermesChat(req, res, url, { json, body, startEvents, sendEvent, required })) return;
        // A stale dashboard must never reach OpenClaw RPC on a Hermes server.
        if (hermes) return json(res, 409, { error: 'This dashboard action uses a different runtime. Reload the page after updating the dashboard and server together.', code: 'DASHBOARD_RUNTIME_MISMATCH' });
        if (route === '/api/sessions' && method === 'GET') return json(res, 200, (await sessions()).map(presentSession));
        if (route === '/api/sessions' && method === 'POST') {
          const input = await body(req);
          const title = input.title || 'New Conversation';
          // Token-only local operators lack the device/principal identity required
          // by OpenClaw's optional session-create idempotency contract. Never retry
          // this write automatically; an uncertain result must be refreshed.
          const result = await rpc('sessions.create', { agentId: input.agentId || (await agent()).id, displayName: required(title, 'title', 500), ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}) });
          return json(res, 201, presentSession({ ...result.entry, key: result.key, displayName: result.entry?.displayName || title }));
        }
        if (segments[1] === 'sessions' && segments.length === 4 && segments[3] === 'messages' && method === 'GET') {
          const result = await rpc('chat.history', { sessionKey: segments[2], limit: 200 });
          return json(res, 200, (result.messages || []).map(presentMessage));
        }
        if (segments[1] === 'sessions' && segments.length === 4 && segments[3] === 'abort' && method === 'POST') {
          const input = await body(req);
          return json(res, 200, await rpc('chat.abort', { sessionKey: segments[2], ...(input.runId ? { runId: input.runId } : {}) }));
        }
        if (segments[1] === 'sessions' && segments.length === 4 && segments[3] === 'turns' && method === 'POST') {
          const input = await body(req);
          const content = required(input.content, 'content', 100000);
          const runId = input.idempotencyKey || randomUUID();
          let text = '';
          let ended = false;
          const finish = () => { if (ended) return; ended = true; clearTimeout(timer); gateway.off('event', listen); gateway.off('disconnected', disconnect); res.end(); };
          const listen = frame => {
            const value = frame.payload;
            if (frame.event !== 'chat' || value?.sessionKey !== segments[2] || value.runId !== runId) return;
            if (value.state === 'delta') { text = value.replace ? value.deltaText : text + value.deltaText; sendEvent(res, 'delta', { text: value.deltaText, replace: Boolean(value.replace) }); }
            else if (value.state === 'final') { const message = value.message ? presentMessage(value.message) : { id: runId, role: 'assistant', content: text, timestamp: new Date().toISOString(), status: 'complete' }; sendEvent(res, 'done', { message }); finish(); }
            else if (value.state === 'error' || value.state === 'aborted') { sendEvent(res, 'error', { message: value.errorMessage || (value.state === 'aborted' ? 'Turn cancelled.' : 'OpenClaw turn failed.') }); finish(); }
            else sendEvent(res, 'status', value);
          };
          const disconnect = () => { sendEvent(res, 'error', { message: 'Gateway disconnected. The turn may continue; refresh this conversation after reconnection.' }); finish(); };
          const timer = setTimeout(() => { sendEvent(res, 'error', { message: 'Stream ended after 30 minutes. The agent may still be working; refresh the conversation.' }); finish(); }, 30 * 60000);
          gateway.on('event', listen); gateway.on('disconnected', disconnect);
          req.on('close', () => { if (res.destroyed) finish(); });
          startEvents(res);
          try {
            const accepted = await rpc('chat.send', { sessionKey: segments[2], message: content, idempotencyKey: runId, ...(input.attachments ? { attachments: input.attachments } : {}) });
            if (!ended) {
              sendEvent(res, 'accepted', { ...accepted, runId });
              if (accepted.status === 'ok') {
                sendEvent(res, 'error', { message: 'This turn already completed. Refresh the conversation to read its saved result.', refresh: true });
                finish();
              }
            }
          } catch (error) { clearTimeout(timer); gateway.off('event', listen); gateway.off('disconnected', disconnect); throw error; }
          return;
        }
        if (route === '/api/agent' && method === 'GET') return json(res, 200, await agent(url.searchParams.get('agentId')));
        if (route === '/api/agent' && method === 'PATCH') {
          const input = await body(req); const selected = input.id || (await agent()).id;
          if ('avatarUrl' in input && !('avatar' in input)) input.avatar = input.avatarUrl;
          if ('agentRuntime' in input) required(input.agentRuntime, 'agentRuntime');
          await rpc('agents.update', { agentId: selected, ...Object.fromEntries(['name', 'model', 'agentRuntime', 'emoji', 'avatar'].filter(k => k in input).map(k => [k, input[k]])) });
          return json(res, 200, await agent(selected));
        }
        if (route === '/api/agents' && method === 'GET') {
          const [roster, history] = await Promise.all([rpc('agents.list'), sessions().catch(() => null)]);
          const latest = history?.sort((a, b) => (new Date(b.updatedAt || 0).getTime() || 0) - (new Date(a.updatedAt || 0).getTime() || 0));
          return json(res, 200, { ...roster, agents: (roster.agents || []).map(bot => ({
            ...bot, lastMessageSnippet: latest ? latest.find(row => (row.agentId || row.key?.split(':')[1]) === bot.id && row.lastMessagePreview)?.lastMessagePreview || '' : null,
          })) });
        }
        if (route === '/api/agents' && method === 'POST') return json(res, 201, await rpc('agents.create', await body(req)));
        if (segments[1] === 'agent' && segments[2] === 'files' && segments.length === 4) {
          const name = segments[3];
          if (!PROFILE_FILES.has(name)) throw new HttpError(400, 'Select a supported agent Markdown file.');
          const agentId = url.searchParams.get('agentId') || (await agent()).id;
          if (method === 'GET') return json(res, 200, await rpc('agents.files.get', { agentId, name }));
          if (method === 'PUT' || method === 'PATCH') {
            const input = await body(req);
            if (typeof input.content !== 'string') throw new HttpError(400, 'content must be text.');
            if (!input.expectedHash && input.expectedMissing !== true) throw new HttpError(400, 'Read the file first and provide expectedHash or expectedMissing.');
            return json(res, 200, await rpc('agents.files.set', { agentId, name, content: input.content, ...(input.expectedHash ? { expectedHash: input.expectedHash } : { expectedMissing: true }) }));
          }
        }
        if (route === '/api/tasks' && method === 'GET') {
          const items = await sessions();
          return json(res, 200, items.map(s => ({ id: s.key, title: s.displayName || s.derivedTitle || s.label || s.key, subtitle: s.lastMessagePreview || s.runStatus || '', timestamp: s.updatedAt ? new Date(s.updatedAt).toISOString() : '', status: s.runStatus === 'running' ? 'in_progress' : s.runStatus === 'failed' ? 'cancelled' : 'completed', group: s.updatedAt ? new Date(s.updatedAt).toLocaleDateString() : '', agentId: s.agentId || (typeof s.key === 'string' ? s.key.split(':')[1] : undefined) || 'main' })));
        }
        if (route === '/api/security/approvals' && method === 'GET') {
          const rows = await sessions();
          const approvals = new Map();
          // Replays are canonical and survive bridge restart. No approval sidecar.
          for (let i = 0; i < rows.length; i += 8) {
            const batch = await Promise.all(rows.slice(i, i + 8).map(s => rpc('sessions.messages.subscribe', { key: s.key, subscriptionId: 'hob-approvals', includeApprovals: true })));
            for (const result of batch) for (const item of result.approvalReplay?.approvals || []) approvals.set(item.id, item);
          }
          return json(res, 200, [...approvals.values()].map(a => {
            const kind = a.presentation?.kind || a.kind;
            return { id: a.id, kind, type: kind === 'exec' ? 'command' : kind === 'system-agent' ? 'configuration' : 'tool', description: a.presentation?.title || a.presentation?.description || 'Approval requested', commandSnippet: a.presentation?.commandText || a.presentation?.command, riskLevel: 'medium', requestedAt: a.createdAtMs ? new Date(a.createdAtMs).toISOString() : '', status: 'pending', details: a };
          }));
        }
        if (segments[1] === 'security' && segments[2] === 'approvals' && segments.length === 4 && method === 'POST') {
          const input = await body(req);
          const current = await rpc('approval.get', { id: segments[3] });
          const decision = { approved: 'allow-once', rejected: 'deny' }[input.decision] || input.decision;
          if (!['allow-once', 'allow-always', 'deny'].includes(decision)) throw new HttpError(400, 'Select allow-once, allow-always, or deny.');
          return json(res, 200, await rpc('approval.resolve', { id: segments[3], kind: current.approval.presentation?.kind || current.approval.kind, decision }));
        }
        if (route === '/api/stats' && method === 'GET') {
          const start = performance.now(); const status = await rpc('status');
          return json(res, 200, { tokensUsed: status.sessions?.recent?.reduce((n, s) => n + (s.totalTokens || 0), 0) || 0, maxTokens: status.sessions?.defaults?.contextTokens || 0, memoryUsageMb: Math.round(process.memoryUsage().rss / 1024 / 1024), latencyMs: Math.round(performance.now() - start), activeProcesses: status.sessions?.recent?.filter(s => s.runStatus === 'running').length || 0, gateway: status });
        }
        if (route === '/api/goals' && method === 'GET') return json(res, 200, await paged('cron.list', 'jobs', { includeDisabled: true }));
        if (route === '/api/goals' && method === 'POST') { const input = await body(req); return json(res, 201, await rpc('cron.add', { ...input, deliver: 'local' })); }
        if (segments[1] === 'goals' && segments.length === 3 && method === 'PATCH') { const input = await body(req); const patch = input.patch ? { ...input.patch, deliver: 'local' } : input.patch; return json(res, 200, await rpc('cron.update', { id: segments[2], patch, ...(input.expectedConfigRevision ? { expectedConfigRevision: input.expectedConfigRevision } : {}) })); }
        if (segments[1] === 'goals' && segments.length === 3 && method === 'DELETE') return json(res, 200, await rpc('cron.remove', { id: segments[2] }));
        if (segments[1] === 'goals' && segments.length === 4 && segments[3] === 'run' && method === 'POST') { const input = await body(req); return json(res, 200, await rpc('cron.run', { id: segments[2], mode: input.mode || 'force' })); }
        if (route === '/api/settings' && method === 'GET') return json(res, 200, await rpc('config.get'));
        if (route === '/api/credentials' && method === 'GET') return json(res, 200, await rpc('secrets.store.list'));
        if (route === '/api/credentials' && method === 'POST') return json(res, 200, await rpc('secrets.store.set', await body(req)));
        if (segments[1] === 'credentials' && segments.length === 3 && method === 'DELETE') return json(res, 200, await rpc('secrets.store.delete', { name: segments[2] }));
        if (route === '/api/settings/schema' && method === 'GET') return json(res, 200, await rpc('config.schema'));
        if (route === '/api/settings' && method === 'PATCH') {
          const input = await body(req);
          required(input.baseHash, 'baseHash');
          if (!input.patch || typeof input.patch !== 'object' || Array.isArray(input.patch)) throw new HttpError(400, 'patch must be a configuration object.');
          const transport = input.patch.gateway;
          const replacesMode = Array.isArray(input.replacePaths) && input.replacePaths.some(path => path === 'gateway' || path === 'gateway.mode');
          if (transport === null || (transport && Object.hasOwn(transport, 'mode') && transport.mode !== 'local') || (replacesMode && transport?.mode !== 'local')) {
            throw new HttpError(400, 'This installation runs its own Gateway. Keep gateway.mode set to local so hob can restart.');
          }
          return json(res, 200, await rpc('config.patch', { raw: JSON.stringify(input.patch), baseHash: input.baseHash, ...(input.replacePaths ? { replacePaths: input.replacePaths } : {}), note: 'Updated in hob settings' }));
        }
        if (route === '/api/browser/tabs' && method === 'GET') return json(res, 200, await rpc('browser.request', { method: 'GET', path: '/tabs', ...(url.searchParams.get('profile') ? { query: { profile: url.searchParams.get('profile') } } : {}) }));
        if (route === '/api/browser/actions' && method === 'POST') {
          const input = await body(req);
          const actions = { start: ['POST', '/start'], open: ['POST', '/tabs/open'], navigate: ['POST', '/navigate'], close: ['DELETE', `/tabs/${encodeURIComponent(input.targetId || '')}`], snapshot: ['GET', '/snapshot'], screenshot: ['POST', '/screenshot'], stop: ['POST', '/stop'] };
          const action = actions[input.action]; if (!action) throw new HttpError(400, 'Unsupported browser action.');
          const payload = Object.fromEntries(['url', 'targetId', 'profile', 'format', 'fullPage'].filter(k => input[k] !== undefined).map(k => [k, input[k]]));
          const result = await rpc('browser.request', { method: action[0], path: action[1], ...(action[0] === 'GET' ? { query: payload } : { body: payload }) });
          if (input.action === 'screenshot' && result.path && stateDir) {
            result.imageUrl = await browserImage(stateDir, result.path);
          }
          return json(res, 200, result);
        }
        if (route === '/api/library' && method === 'GET') {
          const selected = url.searchParams.get('sessionId');
          const rows = selected ? [{ key: selected }] : await sessions();
          const files = new Map();
          const roots = new Set();
          let truncated = false;
          const add = (file, key, root) => {
            if (file.missing || (url.searchParams.get('kind') === 'media' ? !MEDIA.test(file.name) : MEDIA.test(file.name))) return;
            const identity = root ? path.resolve(root, file.path) : `${key}:${file.path}`;
            if (!files.has(identity)) files.set(identity, { ...file, sessionId: key });
          };
          for (let i = 0; i < rows.length; i += 8) {
            const results = await Promise.all(rows.slice(i, i + 8).map(async s => ({ key: s.key, result: await rpc('sessions.files.list', { sessionKey: s.key }) })));
            for (const { key, result } of results) {
              for (const file of result.files || []) add(file, key, result.root);
              if (result.root && !roots.has(result.root)) {
                roots.add(result.root);
                for (const file of result.browser?.entries || []) if (file.kind === 'file') add(file, key, result.root);
                const found = await rpc('sessions.files.list', { sessionKey: key, search: '.' });
                for (const file of found.browser?.entries || []) if (file.kind === 'file') add(file, key, result.root);
                truncated ||= Boolean(result.browser?.truncated || found.browser?.truncated);
              }
            }
          }
          return json(res, 200, { files: [...files.values()], truncated });
        }
        if (route === '/api/library/file' && method === 'GET') {
          const target = { sessionKey: required(url.searchParams.get('sessionId'), 'sessionId'), path: required(url.searchParams.get('path'), 'path') };
          const result = await rpc('sessions.files.get', target);
          if (url.searchParams.has('raw') || url.searchParams.has('download')) {
            const file = result.file;
            if (!file || file.missing) throw new HttpError(404, 'This file is no longer available.');
            if (typeof file.content !== 'string' && MEDIA.test(file.name)) {
              const ref = encodeURIComponent(file.name);
              const assets = await rpc('sessions.files.assets', { ...target, refs: [ref] });
              const asset = assets.assets?.find(a => a.ref === ref);
              if (asset?.error === 'too_large') throw new HttpError(413, 'OpenClaw limits media previews and downloads to 1 MiB per file.');
              if (asset?.error === 'outside_session_boundary') throw new HttpError(403, 'This media is outside the current session file boundary.');
              if (typeof asset?.content === 'string') Object.assign(file, { content: asset.content, contentEncoding: 'base64', mimeType: asset.mimeType });
            }
            if (typeof file.content !== 'string') throw new HttpError(422, 'OpenClaw provides bounded text and media previews for this file. Its full contents are not available through the Gateway file API.');
            const bytes = Buffer.from(file.content, file.contentEncoding === 'base64' ? 'base64' : 'utf8');
            // User artifacts never inherit the app's executable origin authority.
            res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
            res.setHeader('Content-Type', file.mimeType || 'application/octet-stream');
            res.setHeader('Cache-Control', 'no-store');
            if (url.searchParams.has('download') || /html|svg|javascript/i.test(file.mimeType || '')) res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(file.name)}`);
            return res.end(bytes);
          }
          return json(res, 200, result);
        }
        if (route === '/api/rpc' && method === 'POST') {
          const input = await body(req);
          // Settings workflows need plugin/channel/provider-specific screens.
          // Authority and schema remain at the Gateway, with no raw file/exec proxy.
          if (!SETTINGS_RPC_METHODS.has(input.method)) throw new HttpError(403, 'This Gateway method is not exposed by hob.');
          return json(res, 200, await rpc(input.method, input.params || {}));
        }
        throw new HttpError(404, 'API endpoint not found.');
      }
      if (method !== 'GET' && method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
      const root = await realpath(staticDir).catch(() => { throw new HttpError(503, 'Build the web frontend before starting hob.'); });
      const decoded = decodeURIComponent(url.pathname);
      if (decoded.includes('\0') || decoded.includes('\\')) throw new HttpError(400, 'Invalid asset path.');
      let filename = path.resolve(root, `.${decoded}`);
      if (filename !== root && !filename.startsWith(root + path.sep)) throw new HttpError(403, 'Asset path is outside the frontend.');
      let info = await stat(filename).catch(() => null);
      if (!info?.isFile()) { filename = path.join(root, 'index.html'); info = await stat(filename); }
      const resolved = await realpath(filename);
      if (!resolved.startsWith(root + path.sep)) throw new HttpError(403, 'Asset symlink is outside the frontend.');
      res.writeHead(200, { 'Content-Type': MIME[path.extname(filename)] || 'application/octet-stream', 'Content-Length': info.size, 'Cache-Control': path.basename(filename) === 'index.html' ? 'no-cache' : 'public, max-age=3600', 'Content-Security-Policy': "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob: https: http:; font-src 'self'; connect-src 'self' https://cloudflareinsights.com; object-src 'none'; base-uri 'self'; frame-ancestors 'none'" });
      if (method === 'HEAD') res.end(); else createReadStream(resolved).pipe(res);
    } catch (error) {
      const status = error.status || (error.code === 'UNAVAILABLE' || error.code === 'TIMEOUT' ? 503 : error.code === 'INVALID_REQUEST' ? 400 : 502);
      const message = error.status || error.code ? error.message : 'hob could not complete this request.';
      if (!res.headersSent) json(res, status, { error: message, ...(error.code ? { code: error.code } : {}) });
      else { sendEvent(res, 'error', { message }); res.end(); }
    }
  };
  const server = http.createServer((req, res) => {
    const work = serve(req, res);
    requests.add(work);
    void work.finally(() => requests.delete(work)).catch(() => undefined);
  });
  server.requestTimeout = 30000;
  server.headersTimeout = 15000;
  let runPoll;
  let runPollWork;
  if (hermesChat && runJournal) server.once('listening', () => {
    const poll = () => {
      if (runPollWork) return runPollWork;
      runPollWork = Promise.allSettled([hermesChat.reconcile(), ...(canonicalChat ? [canonicalChat.reconcile()] : [])])
        .finally(() => { runPollWork = null; });
      return runPollWork;
    };
    runPoll = setInterval(() => { void poll(); }, 5000);
    runPoll.unref();
    void poll();
  });
  server.once('close', () => clearInterval(runPoll));
  const pushTimer = setInterval(() => { void mobile.flush().catch(() => console.warn('Mobile notification delivery could not be checked.')); }, 10000); pushTimer.unref();
  server.once('close', () => { clearInterval(pushTimer); nativeSessions?.off('event', mobileEvent); mobile.close(); });
  server.once('listening', () => {
    memory?.start();
    botRelay?.start();
    cronDelivery?.start();
  });
  let backgroundClose;
  const stopBackground = () => {
    if (backgroundClose) return backgroundClose;
    clearInterval(runPoll);
    backgroundClose = Promise.allSettled([() => botRelay ? botRelay.close() : memory?.close(), () => cronDelivery?.close(), () => canonicalChat?.close(), () => nativeSessions?.close(), () => browserRoutes?.close(), () => agentComputerRoutes?.close()]
      .map(close => Promise.resolve().then(close)));
    return backgroundClose;
  };
  server.once('close', () => { void stopBackground(); });
  server.cronDelivery = cronDelivery;
  const closed = new Promise(resolve => server.once('close', resolve));
  // HTTP close does not join its async handlers or observer writes. A restart
  // must finish these before opening the same independent journal again.
  server.drain = async () => {
    const background = stopBackground(); // Close upgraded viewer sockets before waiting for HTTP close.
    await closed;
    await Promise.allSettled([...requests, runPollWork, background]);
    await runJournal?.flush();
  };
  server.on('close', () => { for (const res of streams) res.end(); streams.clear(); });
  // Viewer streams are WebSockets, so they never reach the request handler above.
  // Anything that is not a browser stream is refused here rather than left open.
  if (browserRoutes || agentComputerRoutes) server.on('upgrade', (req, socket, head) => {
    if (browserRoutes && browserRoutes.upgrade(req, socket, head)) return;
    if (agentComputerRoutes && agentComputerRoutes.upgrade(req, socket, head)) return;
    socket.destroy();
  });
  return server;
}
