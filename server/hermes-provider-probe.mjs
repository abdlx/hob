import { HermesError } from './hermes-client.mjs';

/**
 * Probe an OpenAI-compatible endpoint with the supplied key.
 * A 401/403 proves the key was rejected; a 200 proves reachability and
 * returns the model list (some endpoints list models without auth, so
 * callers must not claim more than reachability from a 200).
 */
export async function probeCustomEndpoint(input, fetchImpl = fetch) {
  const baseUrl = typeof input?.base_url === 'string' ? input.base_url.trim() : '';
  const apiKey = typeof input?.api_key === 'string' ? input.api_key.trim() : '';
  let url;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new HermesError(400, 'Enter a valid base URL, e.g. https://api.example.com/v1.', 'INVALID_REQUEST');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new HermesError(400, 'Base URL must be http(s) without embedded credentials.', 'INVALID_REQUEST');
  }
  if (!apiKey) throw new HermesError(400, 'Enter an API key.', 'INVALID_REQUEST');
  const modelsUrl = `${baseUrl.replace(/\/+$/, '')}/models`;
  let response;
  try {
    response = await fetchImpl(modelsUrl, {
      headers: { Authorization: `Bearer ${apiKey}`, Accept: 'application/json' },
      signal: AbortSignal.timeout(10000),
      redirect: 'follow',
    });
  } catch {
    throw new HermesError(400, `Could not reach ${url.hostname}. Check the base URL.`, 'PROBE_FAILED');
  }
  if (response.status === 401 || response.status === 403) {
    throw new HermesError(400, `Endpoint rejected the API key (HTTP ${response.status}).`, 'PROBE_FAILED');
  }
  if (!response.ok) {
    throw new HermesError(400, `Endpoint probe failed (HTTP ${response.status}). Check the base URL.`, 'PROBE_FAILED');
  }
  let models = [];
  try {
    const payload = await response.json();
    const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.models) ? payload.models : [];
    models = rows.map(row => (typeof row === 'string' ? row : row?.id || row?.name || '')).filter(Boolean);
  } catch {
    // Reachable but not JSON: still a successful probe, just no model list.
  }
  return { ok: true, models };
}
