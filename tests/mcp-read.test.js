import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { did, listen, stubLogger } from './helpers.js';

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
  const server = await listen(app);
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

test('notifications get 202 with no body and run nothing', async () => {
  let ran = 0;
  const tools = [
    { name: 'spy', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, requiresAuth: false, handler: async () => { ran++; return 'ran'; } },
  ];
  const { app, logger } = fakes({ tools });
  await withServer(app, async (base) => {
    const cases = [
      { jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } },
      { jsonrpc: '2.0', method: 'notifications/anything-else' },
      { jsonrpc: '2.0', id: 7, method: 'notifications/cancelled' }, // the prefix alone makes it a notification
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'spy', arguments: {} } }, // no id: nothing to answer
      { jsonrpc: '2.0', method: 'tools/list' },
      { jsonrpc: '2.0', method: 'initialize', params: {} },
    ];
    for (const body of cases) {
      const res = await rpc(base, body);
      assert.equal(res.status, 202, JSON.stringify(body));
      assert.equal(await res.text(), '', JSON.stringify(body));
    }
    assert.equal(ran, 0, 'a notification never runs a tool');
    assert.equal(logger.logs.info.some((l) => /spy/.test(l)), false);
    // The same call with an id still runs.
    assert.equal((await call(base, 'spy', {})).result.content[0].text, 'ran');
  });
});

test('a logged method is cut to 100 characters with control characters removed', async () => {
  const { app, logger } = fakes();
  await withServer(app, async (base) => {
    const evil = `evil\nINJECTED line\r\u001b[31m\u0000${'x'.repeat(300)}`;
    await rpc(base, { jsonrpc: '2.0', id: 1, method: evil });
    await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: `tool\nINJECTED${'y'.repeat(300)}`, arguments: {} } });
  });
  const lines = logger.logs.info.filter((l) => l.startsWith('MCP '));
  assert.equal(lines.length, 2);
  for (const line of lines) {
    assert.doesNotMatch(line, /[\u0000-\u001f\u007f]/, 'no control characters in a log line');
    assert.ok(line.length < 200, `short line: ${line.length}`);
  }
  assert.match(lines[0], /^MCP evilINJECTED line/);
  assert.equal(lines[0].match(/x+/)[0].length < 100, true);
});

test('POST /mcp is rate limited per IP, harder on callers with no valid token, as JSON an MCP client can read', async () => {
  const verifyMcpToken = async (t) => (t === 'good' ? { did: alice, clientId: 'c' } : null);
  const { app } = fakes({ verifyMcpToken, rateLimits: { anonymous: 3, authenticated: 5 } });
  await withServer(app, async (base) => {
    const ping = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const anon = [];
    for (let i = 0; i < 4; i++) anon.push(await rpc(base, ping));
    assert.deepEqual(anon.map((r) => r.status), [200, 200, 200, 429]);
    const limited = anon[3];
    assert.match(limited.headers.get('content-type'), /json/);
    assert.ok(Number(limited.headers.get('retry-after')) > 0, 'Retry-After is set');
    const body = await limited.json();
    assert.equal(body.jsonrpc, '2.0');
    assert.equal(body.error.code, -32029);
    assert.match(body.error.message, /too many requests/i);
    // A bad token counts as no token.
    assert.equal((await rpc(base, ping, { authorization: 'Bearer bad' })).status, 429);
    // A valid token has its own, larger budget, so anonymous traffic cannot lock it out.
    const authed = [];
    for (let i = 0; i < 6; i++) authed.push((await rpc(base, ping, { authorization: 'Bearer good' })).status);
    assert.deepEqual(authed, [200, 200, 200, 200, 200, 429]);
  });
});

test('the rate limit runs before the body is read: malformed and oversized requests count, then get 429', async () => {
  const { app } = fakes({ rateLimits: { anonymous: 2 } });
  const malformed = '{';
  const oversized = JSON.stringify({ pad: 'x'.repeat(70000) });
  await withServer(app, async (base) => {
    const statuses = [];
    for (const body of [malformed, oversized, malformed, oversized]) statuses.push((await rpc(base, body)).status);
    assert.deepEqual(statuses, [400, 413, 429, 429]);
  });
});

test('the default limits are 60 a minute without a token and 240 with one', async () => {
  const { app } = fakes({ verifyMcpToken: async (t) => (t === 'good' ? { did: alice, clientId: 'c' } : null) });
  await withServer(app, async (base) => {
    const ping = { jsonrpc: '2.0', method: 'notifications/initialized' };
    let anon = 0;
    for (; anon < 70; anon++) if ((await rpc(base, ping)).status === 429) break;
    assert.equal(anon, 60, 'the 61st unauthenticated request is refused');
    let authed = 0;
    for (; authed < 250; authed++) if ((await rpc(base, ping, { authorization: 'Bearer good' })).status === 429) break;
    assert.equal(authed, 240, 'the 241st authenticated request is refused');
  });
});
