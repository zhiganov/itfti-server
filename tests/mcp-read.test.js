import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { did, listen, stubLogger, MCP_HEADERS } from './helpers.js';
import { buildProjectTools } from '../src/mcp/project-tools.js';
import { ProjectPermissionError } from '../src/rules/api.js';

const alice = did('a');
const profile = { did: alice, handle: 'alice.example.test', displayName: 'Alice Example', record: { $type: 'org.itfti.profile', summary: 'Repair guides' }, cid: 'cid-a', source: 'pds' };

const signedIn = async (t) => (t === 'good' ? { did: alice, clientId: 'c' } : null);

function fakes({ verifyMcpToken = signedIn, tools, suppressed, rateLimits, publicBaseUrl = 'https://mcp.example.test' } = {}) {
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
            displayName: 'Alice Example',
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
  const app = createApp({ identity, profileIndex, auth, publicBaseUrl, logger, tools, suppressed, rateLimits });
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

// Signed in unless the test says otherwise; authorization: null sends no credential.
const withAuth = (headers) => {
  const all = { authorization: 'Bearer good', ...headers };
  if (all.authorization === null) delete all.authorization;
  return all;
};
const ANONYMOUS = { authorization: null };
const rpc = (base, body, headers = {}) =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: withAuth({ 'content-type': 'application/json', ...MCP_HEADERS, ...headers }),
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const RESOURCE_METADATA = 'resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource"';
const SCOPES = 'scope="atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution repo:org.itfti.group repo:org.itfti.supports"';
const CHALLENGE = `Bearer ${RESOURCE_METADATA}, ${SCOPES}`;
const call = (base, name, args, headers) =>
  rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, headers).then((r) => r.json());
const payload = (j) => JSON.parse(j.result.content[0].text);

test('initialize returns protocol version, tools capability and server info', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const j = await (await rpc(base, { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })).json();
    assert.equal(j.result.protocolVersion, '2025-11-25');
    assert.deepEqual(j.result.capabilities, { tools: {} });
    assert.equal(j.result.serverInfo.name, 'itfti');
  });
});

test('initialization without a version header negotiates 2025-11-25 rather than claiming batch support', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: MCP_HEADERS.accept, authorization: 'Bearer good' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'init', method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fictional-client', version: '1' } },
      }),
    });
    assert.equal(res.status, 200);
    assert.equal((await res.json()).result.protocolVersion, '2025-11-25');
  });
});

test('subsequent requests require the supported protocol header, including notifications', async () => {
  const { app, logger } = fakes();
  await withServer(app, async (base) => {
    for (const version of [undefined, '', '2025-03-26', '2025-06-18', '2026-07-28', 'not-a-version']) {
      for (const body of [
        { jsonrpc: '2.0', id: 7, method: 'tools/list' },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]) {
        const headers = { 'content-type': 'application/json', accept: MCP_HEADERS.accept, authorization: 'Bearer good' };
        if (version !== undefined) headers['MCP-Protocol-Version'] = version;
        const res = await fetch(`${base}/mcp`, { method: 'POST', headers, body: JSON.stringify(body) });
        assert.equal(res.status, 400, String(version));
        const error = await res.json();
        assert.equal(error.error.code, -32600);
        assert.equal(error.id, body.id ?? null);
        assert.match(error.error.message, /2025-11-25/);
      }
    }
    for (const method of ['GET', 'DELETE']) {
      assert.equal((await fetch(`${base}/mcp`, { method, headers: { authorization: 'Bearer good' } })).status, 400);
      assert.equal((await fetch(`${base}/mcp`, { method, headers: { authorization: 'Bearer good', 'MCP-Protocol-Version': '2025-03-26' } })).status, 400);
    }
    assert.deepEqual(logger.logs.info, [], 'version failures are never dispatched');
  });
});

test('the MCP endpoint rejects invalid supplied Origins on every method and permits native requests', async () => {
  let verified = 0;
  const { app, logger } = fakes({ verifyMcpToken: async () => { verified++; return { did: alice, clientId: 'c' }; } });
  await withServer(app, async (base) => {
    for (const origin of ['https://evil.example.test', 'null', 'https://mcp.example.test.evil.test', 'https://mcp.example.test/path', 'https://user@mcp.example.test']) {
      for (const method of ['GET', 'DELETE', 'POST']) {
        const res = await fetch(`${base}/mcp`, {
          method,
          headers: { ...MCP_HEADERS, 'content-type': 'application/json', origin, authorization: 'Bearer good' },
          ...(method === 'POST' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) } : {}),
        });
        assert.equal(res.status, 403, `${method} ${origin}`);
        assert.equal((await res.json()).error.message, 'Origin not allowed');
      }
    }
    assert.equal(verified, 0, 'invalid Origins are refused before token verification');
    assert.deepEqual(logger.logs.info, []);
    for (const headers of [{}, { origin: 'https://mcp.example.test' }]) {
      const res = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers);
      assert.equal(res.status, 200);
    }
  });
});

test('a bad public URL leaves native signed-in requests available but fails closed for a supplied Origin', async () => {
  const { app } = fakes({ publicBaseUrl: 'not-a-url' });
  await withServer(app, async (base) => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    assert.equal((await rpc(base, body)).status, 200);
    assert.equal((await rpc(base, body, { origin: 'https://mcp.example.test' })).status, 403);
    assert.equal((await rpc(base, body, { origin: 'not-a-url' })).status, 403);
  });
});

test('ping responds with an empty result without reading profiles', async () => {
  const { app, calls } = fakes();
  await withServer(app, async (base) => {
    const res = await rpc(base, { jsonrpc: '2.0', id: 'ping-1', method: 'ping' });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: 'ping-1', result: {} });
    assert.deepEqual(calls, { search: [], read: [] });
  });
});

test('batches, invalid request IDs and notifications with IDs are refused without running tools', async () => {
  let ran = 0;
  const tools = [{
    name: 'spy', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {},
    requiresAuth: false, handler: async () => { ran++; return 'ran'; },
  }];
  const { app } = fakes({ tools });
  await withServer(app, async (base) => {
    const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'spy', arguments: {} } };
    for (const body of [[], [request], [request, { ...request, id: 2 }]]) {
      const res = await rpc(base, body);
      assert.equal(res.status, 400);
      const error = await res.json();
      assert.equal(Array.isArray(error), false);
      assert.equal(error.error.code, -32600);
    }
    for (const id of [null, true, {}, [], 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      const res = await rpc(base, { ...request, id });
      assert.equal(res.status, 400);
      assert.equal((await res.json()).id, null);
    }
    const notification = await rpc(base, { jsonrpc: '2.0', id: 7, method: 'notifications/cancelled' });
    assert.equal(notification.status, 400);
    assert.equal((await notification.json()).error.code, -32600);
    assert.equal(ran, 0);
    for (const id of [0, 'request-1']) {
      const res = await rpc(base, { ...request, id });
      assert.equal(res.status, 200);
      assert.equal((await res.json()).id, id);
    }
    assert.equal(ran, 2);
  });
});

test('tools/list shows both read tools annotated read-only', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    const j = await (await rpc(base, { jsonrpc: '2.0', id: 2, method: 'tools/list' })).json();
    const read = j.result.tools.filter((t) => ['profile_get', 'profile_search'].includes(t.name));
    assert.equal(read.length, 2);
    for (const t of read) {
      assert.deepEqual(t.annotations, { title: t.name === 'profile_get' ? 'Read a profile' : 'Search profiles', readOnlyHint: true, destructiveHint: false });
      assert.equal(t.title, t.annotations.title);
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
      profiles: [{ did: alice, handle: 'alice.example.test', displayName: 'Alice Example', summary: 'Repair guides', areas: ['Repair'], updatedAt: '2026-02-01T00:00:00Z' }],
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
      const res = await fetch(`${base}/mcp`, { method, headers: { ...MCP_HEADERS, authorization: 'Bearer good' } });
      assert.equal(res.status, 405);
      assert.match(res.headers.get('allow'), /POST/);
    }
  });
});

test('an invalid bearer gets 401 with the invalid_token challenge', async () => {
  const { app, calls } = fakes();
  await withServer(app, async (base) => {
    const res = await rpc(
      base,
      { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'profile_get', arguments: { actor: alice } } },
      { authorization: 'Bearer junk' },
    );
    assert.equal(res.status, 401);
    assert.equal(res.headers.get('www-authenticate'), `${CHALLENGE}, error="invalid_token"`);
    assert.equal((await res.json()).error.code, -32001);
    assert.deepEqual(calls.read, []);
  });
});

test('bad credentials never run tools or hide behind notifications, while valid bearer schemes are case insensitive', async () => {
  const ran = [];
  const tools = [{
    name: 'private', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {},
    requiresAuth: true, handler: async (args, ctx) => { ran.push(ctx.did); return { did: ctx.did }; },
  }];
  const { app, logger } = fakes({
    tools,
    verifyMcpToken: async (token) => {
      if (token === 'broken') throw new Error('private verifier details');
      return token === 'good' ? { did: alice, clientId: 'c' } : null;
    },
  });
  await withServer(app, async (base) => {
    for (const authorization of ['', 'Basic not-a-bearer', 'Bearer ', 'Bearer tok-expired-secret-123', 'Bearer broken']) {
      for (const body of [
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'private', arguments: {} } },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
      ]) {
        const res = await rpc(base, body, { authorization });
        assert.equal(res.status, 401);
        assert.match(res.headers.get('www-authenticate'), /error="invalid_token"/);
        const text = await res.text();
        assert.deepEqual(JSON.parse(text).error, { code: -32001, message: 'Invalid or expired access token' });
        assert.doesNotMatch(text, /private verifier details|not-a-bearer|tok-expired-secret-123|broken/);
      }
    }
    assert.deepEqual(ran, []);
    assert.deepEqual(logger.logs.info, []);
    const anonymous = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' }, ANONYMOUS);
    assert.equal(anonymous.status, 401, 'no credential means sign in first, even to list tools');
    assert.equal(anonymous.headers.get('www-authenticate'), CHALLENGE);
    for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
      const res = await rpc(base, {
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'private', arguments: {} },
      }, { authorization: `${scheme} good` });
      assert.equal(res.status, 200);
    }
    assert.deepEqual(ran, [alice, alice, alice]);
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

test('a tool call: 401 with WWW-Authenticate when unauthenticated, runs when authenticated', async () => {
  const tools = [
    { name: 'needs_auth', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, handler: async (args, ctx) => ({ did: ctx.did }) },
  ];
  const { app } = fakes({ tools });
  await withServer(app, async (base) => {
    const body = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'needs_auth', arguments: {} } };
    for (const headers of [ANONYMOUS, { authorization: 'Bearer bad' }]) {
      const res = await rpc(base, body, headers);
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), CHALLENGE + (headers.authorization ? ', error="invalid_token"' : ''));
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
    for (let i = 0; i < 4; i++) anon.push(await rpc(base, ping, ANONYMOUS));
    assert.deepEqual(anon.map((r) => r.status), [401, 401, 401, 429]);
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
    for (const body of [malformed, oversized, malformed, oversized]) statuses.push((await rpc(base, body, ANONYMOUS)).status);
    assert.deepEqual(statuses, [400, 413, 429, 429]);
  });
});

test('the default limits are 60 a minute without a token and 240 with one', async () => {
  const { app } = fakes({ verifyMcpToken: async (t) => (t === 'good' ? { did: alice, clientId: 'c' } : null) });
  await withServer(app, async (base) => {
    const ping = { jsonrpc: '2.0', method: 'notifications/initialized' };
    let anon = 0;
    for (; anon < 70; anon++) if ((await rpc(base, ping, ANONYMOUS)).status === 429) break;
    assert.equal(anon, 60, 'the 61st unauthenticated request is refused');
    let authed = 0;
    for (; authed < 250; authed++) if ((await rpc(base, ping, { authorization: 'Bearer good' })).status === 429) break;
    assert.equal(authed, 240, 'the 241st authenticated request is refused');
  });
});

test('unauthenticated initialize, tools/list and GET get 401 with the resource metadata and scope challenge (#85)', async () => {
  const { app, logger } = fakes();
  await withServer(app, async (base) => {
    for (const body of [
      { jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'ping' },
    ]) {
      const res = await rpc(base, body, ANONYMOUS);
      assert.equal(res.status, 401, body.method);
      assert.equal(res.headers.get('www-authenticate'), CHALLENGE);
      assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: body.id, error: { code: -32001, message: 'Authentication required' } });
    }
    // Sign-in comes before the version check, so a client that sends no version still learns to sign in.
    const unversioned = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    });
    assert.equal(unversioned.status, 401);
    const get = await fetch(`${base}/mcp`, { headers: MCP_HEADERS });
    assert.equal(get.status, 401);
    assert.equal(get.headers.get('www-authenticate'), CHALLENGE);
    const initialize = await rpc(base, { jsonrpc: '2.0', id: 'init', method: 'initialize', params: {} }, { authorization: 'Bearer expired' });
    assert.equal(initialize.status, 401);
    assert.equal(initialize.headers.get('www-authenticate'), `${CHALLENGE}, error="invalid_token"`);
  });
  assert.deepEqual(logger.logs.info, ['MCP initialize refused: no access token', 'MCP tools/list refused: no access token', 'MCP ping refused: no access token', 'MCP tools/list refused: no access token']);
});

test('OPTIONS on the MCP endpoint answers without a token', async () => {
  const { app } = fakes();
  await withServer(app, async (base) => {
    for (const headers of [{}, { origin: 'https://mcp.example.test', 'access-control-request-method': 'POST' }]) {
      const res = await fetch(`${base}/mcp`, { method: 'OPTIONS', headers });
      assert.equal(res.status, 200);
      assert.match(res.headers.get('allow'), /POST/);
    }
  });
});

test('tools carry securitySchemes in _meta and top level, base scope by default', async () => {
  const tools = [{ name: 'spy', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, handler: async () => 'ran' }];
  const { app } = fakes({ tools });
  await withServer(app, async (base) => {
    const j = await (await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).json();
    const securitySchemes = [{ type: 'oauth2', scopes: ['atproto'] }];
    assert.deepEqual(j.result.tools, [{ name: 'spy', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, securitySchemes, _meta: { securitySchemes } }]);
  });
});

test('a write the account server refuses for a missing permission answers with its message and an insufficient_scope challenge', async () => {
  const message = 'Funding needs a new approval. Sign in again to add or change funding.';
  const tools = buildProjectTools({
    auth: {}, projects: {}, handover: {}, contributions: {}, pending: {}, publicBaseUrl: 'https://mcp.example.test',
    funding: { list: async () => { throw new ProjectPermissionError(message); } },
  });
  const { app } = fakes({ tools });
  await withServer(app, async (base) => {
    const res = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'funding_list', arguments: {} } });
    assert.equal(res.status, 200);
    const { result } = await res.json();
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, message);
    assert.deepEqual(result._meta, { 'mcp/www_authenticate': [`Bearer error="insufficient_scope", ${SCOPES}, ${RESOURCE_METADATA}, error_description="${message}"`] });
  });
});
