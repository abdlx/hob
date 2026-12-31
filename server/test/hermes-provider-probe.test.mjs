import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeCustomEndpoint } from '../hermes-provider-probe.mjs';

test('probe sends the key to /models and returns model ids', async () => {
  let seen;
  const result = await probeCustomEndpoint(
    { base_url: 'https://apihost.example/v1/', api_key: 'synthetic-key' },
    async (url, init) => {
      seen = { url, auth: init.headers.Authorization };
      return { ok: true, status: 200, json: async () => ({ data: [{ id: 'glm-test' }, { id: 'other' }] }) };
    },
  );
  assert.equal(seen.url, 'https://apihost.example/v1/models');
  assert.equal(seen.auth, 'Bearer synthetic-key');
  assert.deepEqual(result, { ok: true, models: ['glm-test', 'other'] });
});

test('probe rejects a refused key and invalid base URLs', async () => {
  await assert.rejects(
    probeCustomEndpoint({ base_url: 'https://x.example/v1', api_key: 'bad' },
      async () => ({ ok: false, status: 401, json: async () => ({}) })),
    /rejected the API key \(HTTP 401\)/,
  );
  await assert.rejects(probeCustomEndpoint({ base_url: 'ftp://x.example', api_key: 'k' }), /http\(s\)/);
  await assert.rejects(probeCustomEndpoint({ base_url: 'https://x.example/v1', api_key: '' }), /API key/);
});
