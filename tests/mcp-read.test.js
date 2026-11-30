import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { did, stubLogger } from './helpers.js';

const alice = did('a');
const profile = { did: alice, handle: 'alice.example.test', record: { $type: 'org.itfti.profile', summary: 'Repair guides' }, cid: 'cid-a', source: 'pds' };

function fakes({ verifyMcpToken = async () => null, tools, suppressed, rateLimits } = {}) {
  const logger = stubLogger();
  const calls = { search: [], read: [] };
  const identity = {
    async resolveActor(actor) {
      const a = String(actor).replace(/^@/, '');
      if (a === alice || a === 'alice.example.test') return alice;
      throw new Error('internal: ENOTFOUND https://user:secret@host/x');
    },
    async readProfile(d) {
      calls.read.push(d);
      return d === alice ? profile : null;
    },
  };
  const profileIndex = {
    search(args) {
      calls.search.push(args);
      return {
        profiles: [
          {
            did: alice,
            handle: 'alice.example.test',
            record: { summary: 'Repair guides', areas: ['Repair'], updatedAt: '2026-02-01T00:00:00Z', createdAt: '2026-01-01T00:00:00Z', report: 'x'.repeat(5000) },
            cid: 'cid-a',
          },
        ],
        cursor: 'next',
      };
    },
    get: () => null,
  };
  const auth = { router: (req, res, next) => next(), verifyMcpToken };
  const app = createApp({ identity, profileIndex, auth, publicBaseUrl: 'https://mcp.example.test', logger, tools, suppressed, rateLimits });
  return { app, logger, calls, identity };
}

async function withServer(app, fn) {
  const server = app.listen(0);
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const rpc = (base, body, headers = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const call = (base, name, args, headers) =>
  rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers).then((r) => r.json());
const payload = (j) => JSON.parse(j.result.content[0].text);

test('initialize returns protocol version, tools capability and server info', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const j = await (await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
    assert.equal(j.result.protocolVersion, '2025-03-26');
    assert.deepEqual(j.result.capabilities, { tools: {} });
    assert.equal(j.result.serverInfo.name, 'itfti');
  });
});

test('tools/list shows both read tools annotated read-only', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const j = await (await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    const read = j.result.tools.filter((t) => ['profile_get', 'profile_search'].includes(t.name));
    assert.equal(read.length, 2);
    for (const t of read) {
      assert.deepEqual(t.annotations, { readOnlyHint: true });
      assert.equal(t.inputSchema.type, 'object');
      assert.equal('handler' in t, false);
    }
  });
});

test('profile_get by handle (with @) and by DID', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    assert.deepEqual(payload(await call(base, 'profile_get', { actor: '@alice.example.test' })), profile);
    assert.deepEqual(payload(await call(base, 'profile_get', { actor: alice })), profile);
  });
});

test('unknown handle gives a plain error with no stack, URL or credentials', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const j = await call(base, 'profile_get', { actor: 'nobody.example.test' });
    assert.equal(j.result.isError, true);
    const text = j.result.content[0].text;
    assert.match(text, /nobody\.example\.test/);
    assert.doesNotMatch(text, /secret|https?:|at .*\(|ENOTFOUND/);
  });
});

test('a resolved actor with no published profile says so plainly', async () => {
  const { app, identity } = fakes();
  identity.readProfile = async () => null;
  await withServer(app, async (base) => {
    const j = await call(base, 'profile_get', { actor: alice });
    assert.equal(j.result.content[0].text, `No published ItF profile for ${alice}.`);
  });
});

test('profile_get validates arguments', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    for (const args of [{}, { actor: 5 }, { actor: 'a'.repeat(254) }, { actor: '' }]) {
      const j = await call(base, 'profile_get', args);
      assert.equal(j.result.isError, true);
    }
  });
});

test('profile_search clamps limit and returns the reduced shape', async () => {
  const { app, calls } = fakes();
  await withServer(app, async (base) => {
    const j = await call(base, 'profile_search', { q: 'repair', limit: 500 });
    assert.equal(calls.search[0].limit, 100);
    assert.equal(calls.search[0].q, 'repair');
    assert.deepEqual(payload(j), {
      profiles: [{ did: alice, handle: 'alice.example.test', summary: 'Repair guides', areas: ['Repair'], updatedAt: '2026-02-01T00:00:00Z' }],
    });
    await call(base, 'profile_search', {});
    assert.equal(calls.search[1].limit, 20);
    await call(base, 'profile_search', { limit: 0 });
    assert.equal(calls.search[2].limit, 1);
    assert.equal((await call(base, 'profile_search', { q: 'x'.repeat(201) })).result.isError, true);
    assert.equal((await call(base, 'profile_search', { limit: 'ten' })).result.isError, true);
  });
});

test('notifications/initialized returns 202', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const res = await rpc(base, { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.equal(res.status, 202);
  });
});

test('GET and DELETE /mcp return 405', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${base}/mcp`, { method });
      assert.equal(res.status, 405);
      assert.match(res.headers.get('allow'), /POST/);
    }
  });
});

test('an invalid bearer still gets read-tool results', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const res = await rpc(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'profile_get', arguments: { actor: alice } } },
      { authorization: 'Bearer junk' },
    );
    assert.equal(res.status, 200);
    assert.deepEqual(payload(await res.json()), profile);
  });
});

test('malformed JSON-RPC gives -32600, unknown tool -32602, unknown method -32601', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    assert.equal((await (await rpc(base, { id: 1, method: 'tools/list' })).json()).error.code, -32600);
    assert.equal((await (await rpc(base, '[1,2')).json()).error.code, -32600);
    assert.equal((await (await rpc(base, '"str"')).json()).error.code, -32600);
    assert.equal((await (await rpc(base, { jsonrpc: '2.0', id: 1, method: 5 })).json()).error.code, -32600);
    assert.equal((await call(base, 'nope', {})).error.code, -32602);
    assert.equal((await (await rpc(base, { jsonrpc: '2.0', id: 1, method: 'bogus' })).json()).error.code, -32601);
  });
});

test('a request body over 64 KB is refused', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const res = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list', pad: 'x'.repeat(70000) });
    assert.equal(res.status, 413);
  });
});

test('logs method, tool and DID, never arguments or tokens', async () => {
  const { app, logger } = fakes({ verifyMcpToken: async (t) => (t === 'tok-good-123' ? { did: alice, clientId: 'c' } : null) });
  await withServer(app, async (base) => {
    await call(base, 'profile_get', { actor: 'secret-arg.example.test' }, { authorization: 'Bearer tok-good-123' });
  });
  const all = JSON.stringify(logger.logs);
  assert.match(all, /tools\/call/);
  assert.match(all, /profile_get/);
  assert.match(all, new RegExp(alice));
  assert.doesNotMatch(all, /tok-good-123|secret-arg/);
});

test('a tool that requires auth: 401 with WWW-Authenticate when unauthenticated, runs when authenticated', async () => {
  const tools = [
    { name: 'needs_auth', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, requiresAuth: true, handler: async (args, ctx) => ({ did: ctx.did }) },
  ];
  const { app } = fakes({ tools, verifyMcpToken: async (t) => (t === 'good' ? { did: alice, clientId: 'c' } : null) });
  await withServer(app, async (base) => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'needs_auth', arguments: {} } };
    for (const headers of [{}, { authorization: 'Bearer bad' }]) {
      const res = await rpc(base, body, headers);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), 'Bearer resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"');
    }
    const ok = await rpc(base, body, { authorization: 'Bearer good' });
    assert.equal(ok.status, 200);
    assert.deepEqual(payload(await ok.json()), { did: alice });
  });
});

test('profile_get does not serve a suppressed DID and makes no PDS read', async () => {
  const { app, calls } = fakes({ suppressed: new Set([alice]) });
  await withServer(app, async (base) => {
    for (const actor of [alice, '@alice.example.test']) {
      const j = await call(base, 'profile_get', { actor });
      assert.equal(j.result.content[0].text, `No published ItF profile for ${actor.replace(/^@/, '')}.`);
    }
    assert.deepEqual(calls.read, [], 'no read for a suppressed DID');
  });
});
