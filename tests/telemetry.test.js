import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { createTelemetry } from '../src/telemetry.js';
import { ScopeRequiredError, ToolError } from '../src/mcp/tools.js';
import { did, fakeMcpAuth, listen, stubLogger, SIGNED_IN_MCP_HEADERS } from './helpers.js';

const URL_ = 'https://axiom.example.test/v1/traces';
const DAY = 86_400_000;

function setup({ respond = async () => new Response('{}'), at = Date.parse('2026-12-23T10:00:00Z') } = {}) {
  const sent = [];
  const clock = { at };
  const logger = stubLogger();
  const telemetry = createTelemetry({
    token: 'ingest-only', dataset: 'itfti', url: URL_, logger, now: () => clock.at,
    fetch: async (url, options) => { sent.push({ url, ...options, body: JSON.parse(options.body) }); return respond(); },
  });
  const spans = () => sent.flatMap(({ body }) => body.resourceSpans[0].scopeSpans[0].spans).map((span) => ({
    name: span.name, failed: span.status.code === 2,
    ...Object.fromEntries(span.attributes.map(({ key, value }) => [key, value.stringValue])),
  }));
  return { telemetry, sent, clock, logger, spans };
}

const tool = (name, handler) => ({ name, description: name, inputSchema: { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false }, handler });
const tools = [
  tool('works', async () => 'private result'),
  tool('says_no', async () => { throw new ToolError('private message about alice.example.test'); }),
  tool('breaks', async () => { throw new Error('private internals'); }),
  tool('needs_scope', async () => { throw new ScopeRequiredError('Sign in again.'); }),
];

async function withServer(telemetry, fn) {
  const logger = stubLogger();
  const server = await listen(createApp({ identity: {}, profileIndex: { search: () => ({}), get: () => null }, auth: fakeMcpAuth(), publicBaseUrl: 'https://mcp.example.test', logger, tools, telemetry }));
  const post = (body, headers = {}) => fetch(`http://127.0.0.1:${server.address().port}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...SIGNED_IN_MCP_HEADERS, ...headers }, body: JSON.stringify({ jsonrpc: '2.0', ...body }),
  });
  try {
    await fn(post);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('each signed-in request sends its method, tool, outcome and app, and nothing private', async () => {
  const { telemetry, sent, spans } = setup();
  const call = (name, args = {}) => ({ id: 1, method: 'tools/call', params: { name, arguments: args } });
  await withServer(telemetry, async (post) => {
    await post({ id: 1, method: 'initialize', params: {} }, { 'user-agent': 'claude-code/2.1.354 (cli)' });
    await post(call('works', { q: 'private search' }), { 'user-agent': 'Claude-User' });
    await post(call('says_no'), { 'user-agent': 'private-agent alice' });
    await post(call('breaks'));
    await post(call('needs_scope'));
    await post(call('works', { q: ['private argument'] }));
    await post(call('private tool name'));
    await post({ id: 1, method: 'private/method' });
    await post({ id: 1, method: 'server/discover' }, { 'mcp-protocol-version': '2026-07-28' });
    await post({ method: 'notifications/initialized' });
    await post({ id: 1, method: 'tools/list' }, { authorization: 'Bearer wrong' });
  });
  await telemetry.flush();
  telemetry.stop();
  assert.deepEqual(spans().map((s) => [s.name, s['gen_ai.tool.name'], s['error.type'], s.failed]), [
    ['initialize', undefined, undefined, false],
    ['tools/call works', 'works', undefined, false],
    ['tools/call says_no', 'says_no', 'tool_error', true],
    ['tools/call breaks', 'breaks', 'internal_error', true],
    ['tools/call needs_scope', 'needs_scope', 'insufficient_scope', false],
    ['tools/call works', 'works', 'invalid_arguments', false],
    ['tools/call', undefined, 'unknown_tool', false],
    ['other', undefined, 'method_not_found', false],
    ['server/discover', undefined, 'unsupported_protocol', false],
  ]);
  assert.deepEqual(spans().slice(0, 3).map((s) => s['mcp.client.name']), ['claude-code', 'claude', 'other']);
  assert.equal(sent[0].url, URL_);
  assert.equal(sent[0].headers['x-axiom-dataset'], 'itfti');
  const allowed = new Set(['mcp.method.name', 'gen_ai.operation.name', 'gen_ai.tool.name', 'error.type', 'mcp.client.name', 'enduser.id', 'name', 'failed']);
  for (const span of spans()) for (const key of Object.keys(span)) assert.ok(allowed.has(key), key);
  assert.doesNotMatch(JSON.stringify(sent.map(({ body }) => body)), /private|alice|did:|127\.0\.0\.1|Bearer/i);
});

test('a person keeps one code for a day, and it changes the next day', async () => {
  const { telemetry, clock, spans } = setup();
  const request = (letter) => telemetry.start({ method: 'ping', did: did(letter) }).end();
  request('a'); request('a'); request('b');
  clock.at += DAY;
  request('a');
  await telemetry.flush();
  telemetry.stop();
  const [first, again, other, tomorrow] = spans().map((s) => s['enduser.id']);
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.equal(again, first);
  assert.notEqual(other, first);
  assert.notEqual(tomorrow, first);
});

test('a request dropped before the reply is cancelled, and counted once', async () => {
  const { telemetry, spans } = setup();
  const call = telemetry.start({ method: 'tools/call', did: did('a') });
  call.tool('works');
  call.end(false);
  call.end();
  await telemetry.flush();
  telemetry.stop();
  assert.deepEqual(spans().map((s) => [s.name, s['error.type'], s.failed]), [['tools/call works', 'cancelled', false]]);
});

test('an outage drops traces with one warning that holds no secrets', async () => {
  let down = true;
  const { telemetry, sent, logger } = setup({ respond: async () => { if (down) throw new TypeError('fetch failed for ingest-only'); return new Response('no', { status: 403 }); } });
  const send = async () => { telemetry.start({ method: 'ping', did: did('a') }).end(); await telemetry.flush(); };
  await send(); await send();
  down = false;
  await send();
  telemetry.stop();
  assert.equal(sent.length, 3);
  assert.deepEqual(logger.logs.warn, ['Telemetry could not be sent (TypeError)']);
});

test('without a token or dataset nothing is collected or sent', async () => {
  const fetch = () => assert.fail('nothing may be sent');
  for (const missing of [{ token: 'x' }, { dataset: 'x' }, {}]) {
    const telemetry = createTelemetry({ url: URL_, fetch, ...missing });
    await withServer(telemetry, async (post) => assert.equal((await post({ id: 1, method: 'ping' })).status, 200));
    await telemetry.flush();
    telemetry.stop();
  }
});
