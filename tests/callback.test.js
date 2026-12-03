// The return from Bluesky, end to end: the real routes and the installed ATProto library.
// Only outside HTTP and DNS are faked. The library sends its own `state` to the account
// server and keeps ours as `appState`, so a stand-in that echoes ours cannot test this route.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/index.js';
import { createStore } from '../src/store.js';
import { createAuth, SESSION_COOKIE } from '../src/auth/index.js';
import { SCOPE } from '../src/rules/config.js';
import { did, listen, stubLogger } from './helpers.js';

const BASE = 'https://mcp.example.test';
const REDIRECT = 'http://127.0.0.1:9999/callback';
const PDS = 'https://pds.example.test';
const ISSUER = 'https://issuer.example.test';
const USER = did('a');
const MINUTE = 60 * 1000;

const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

// The account server. `sentState` is the state it was given; `tokenCalls` counts code exchanges.
function fakeNetwork() {
  const net = { sentState: null, tokenCalls: 0 };
  net.fetch = async (input, init) => {
    const request = new Request(input, init);
    switch (request.url) {
      case `${PDS}/.well-known/oauth-protected-resource`:
        return json({ resource: PDS, authorization_servers: [ISSUER] });
      case `${ISSUER}/.well-known/oauth-authorization-server`:
        return json({
          issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
          pushed_authorization_request_endpoint: `${ISSUER}/par`,
          token_endpoint_auth_methods_supported: ['private_key_jwt'],
          token_endpoint_auth_signing_alg_values_supported: ['ES256'],
          dpop_signing_alg_values_supported: ['ES256'], response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true,
        });
      case `${ISSUER}/par`:
        net.sentState = new URLSearchParams(await request.text()).get('state');
        return json({ request_uri: 'urn:ietf:params:oauth:request_uri:fictional', expires_in: 60 });
      case `${ISSUER}/token`:
        net.tokenCalls++;
        return json({ token_type: 'DPoP', sub: USER, scope: SCOPE, expires_in: 3600, access_token: 'fictional-access', refresh_token: 'fictional-refresh' });
      case `https://plc.directory/${encodeURIComponent(USER)}`:
        return json({
          '@context': 'https://www.w3.org/ns/did/v1', id: USER, alsoKnownAs: ['at://someone.example.test'],
          service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }],
        });
      default:
        throw new Error(`Unexpected outside request: ${request.url}`);
    }
  };
  return net;
}

async function withServer(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-callback-'));
  const logger = stubLogger();
  const net = fakeNetwork();
  const clock = { t: Date.now() };
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger });
  const auth = await createAuth({
    store, logger, publicBaseUrl: BASE, jwtSecret: 'a-throwaway-secret-that-is-long-enough-for-tests',
    privateKeyB64: Buffer.from(JSON.stringify({ ...jwk, kid: 'test-key', alg: 'ES256', use: 'sig' })).toString('base64'),
    fetch: net.fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }], now: () => clock.t,
  });
  const server = await listen(createApp({ auth, logger }));
  try {
    await fn({ auth, net, clock, url: `http://127.0.0.1:${server.address().port}` });
  } finally {
    server.close();
    server.closeAllConnections();
    await store.saveNow();
    await fs.rm(dir, { recursive: true, force: true });
  }
}

// A browser's cookies, as far as these tests need: a cookie goes only to paths under its
// Path, a Strict cookie is not sent on the return from another site, and it expires.
function browser(clock) {
  const jar = new Map();
  return {
    keep(res) {
      for (const line of res.headers.getSetCookie()) {
        const [pair, ...attributes] = line.split(';').map((s) => s.trim());
        const attribute = (name) => attributes.find((a) => a.toLowerCase().startsWith(`${name}=`))?.slice(name.length + 1);
        const at = pair.indexOf('=');
        jar.set(pair.slice(0, at), {
          pair, path: attribute('path') || '/', sameSite: (attribute('samesite') || 'lax').toLowerCase(),
          expires: attribute('max-age') === undefined ? Infinity : clock.t + Number(attribute('max-age')) * 1000,
        });
      }
      return res;
    },
    header(pathname, { crossSite = false } = {}) {
      const under = (p) => p === '/' || pathname === p || pathname.startsWith(`${p}/`);
      const sent = [...jar.values()].filter((c) => under(c.path) && c.expires > clock.t && !(crossSite && c.sameSite === 'strict'));
      return sent.length ? { cookie: sent.map((c) => c.pair).join('; ') } : {};
    },
  };
}

async function openConsent(t, who) {
  const client = await (await fetch(`${t.url}/mcp/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Test client' }),
  })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: `state-${client.client_id}`,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
  });
  const page = who.keep(await fetch(`${t.url}/mcp/authorize?${query}`, { headers: who.header('/mcp/authorize') }));
  const consentId = (await page.text()).match(/name="consent_id" value="([^"]+)"/)[1];
  return { client, verifier, consentId };
}

const post = (t, who, pathname, body) =>
  fetch(`${t.url}${pathname}`, {
    method: 'POST', redirect: 'manual', body: new URLSearchParams(body),
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, ...who.header(pathname) },
  }).then(who.keep);

async function allow(t, who, flow, { allowProfileUpdates = false } = {}) {
  const page = await post(t, who, '/mcp/consent', {
    consent_id: flow.consentId, decision: 'allow',
    ...(allowProfileUpdates && { allow_profile_updates: 'yes' }),
  });
  assert.equal(page.status, 200);
  return { ...flow, flowId: (await page.text()).match(/name="flow_id" value="([^"]+)"/)[1] };
}

// The library resolves an account server address like a handle, without DNS.
async function goToBluesky(t, who, flow) {
  const res = await post(t, who, '/mcp/handle', { flow_id: flow.flowId, handle: PDS });
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith(`${ISSUER}/authorize`));
  return { ...flow, state: t.net.sentState };
}

const startSignIn = async (t, who) => goToBluesky(t, who, await allow(t, who, await openConsent(t, who)));

const returnFromBluesky = (t, who, state, result = { code: 'fictional-code' }) =>
  fetch(`${t.url}/auth/callback?${new URLSearchParams({ iss: ISSUER, state, ...result })}`, {
    redirect: 'manual', headers: who.header('/auth/callback', { crossSite: true }),
  });

const browserSessions = (res) => res.headers.getSetCookie().filter((c) => c.startsWith(`${SESSION_COOKIE}=`));

async function assertRefused(t, res, message) {
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  const html = await res.text();
  assert.match(html, message);
  assert.match(html, /Return to the app or page where you started sign-in/);
  assert.doesNotMatch(html, /name="flow_id"/);
  assert.equal(res.headers.get('location'), null);
  assert.deepEqual(browserSessions(res), []);
  assert.equal(t.net.tokenCalls, 0, 'the Bluesky code must not be exchanged');
}

async function assertSignedIn(t, flow, res, { allowProfileUpdates = false } = {}) {
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get('location'));
  assert.equal(target.origin + target.pathname, REDIRECT);
  assert.equal(target.searchParams.get('state'), `state-${flow.client.client_id}`);
  assert.deepEqual(browserSessions(res), [], 'an MCP sign-in does not start a browser session');
  const tokens = await fetch(`${t.url}/mcp/token`, {
    method: 'POST',
    body: new URLSearchParams({
      grant_type: 'authorization_code', code: target.searchParams.get('code'), client_id: flow.client.client_id,
      redirect_uri: REDIRECT, code_verifier: flow.verifier,
    }),
  });
  assert.equal(tokens.status, 200);
  const ctx = t.auth.verifyMcpToken((await tokens.json()).access_token);
  assert.equal(ctx?.did, USER);
  assert.equal(ctx?.clientId, flow.client.client_id);
  assert.equal(t.auth.canPublishProfileUpdate(ctx), allowProfileUpdates);
}

test('the browser that clicked Allow returns to the app with a working code', () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
}));

test('a failed Bluesky return offers a retry with the same publishing permission', () => withServer(async (t) => {
  const me = browser(t.clock);
  const opened = await openConsent(t, me);
  const flow = await goToBluesky(t, me, await allow(t, me, opened, { allowProfileUpdates: true }));
  const failed = await returnFromBluesky(t, me, flow.state, { error: 'access_denied' });
  assert.equal(failed.status, 400);
  assert.match(failed.headers.get('content-type'), /^text\/html/);
  assert.deepEqual(browserSessions(failed), []);
  assert.equal(t.net.tokenCalls, 0);
  const html = await failed.text();
  assert.match(html, /Enter your handle to try again/);
  assert.match(html, /The connected app can publish updates/);
  assert.match(html, /<form method="POST" action="\/mcp\/handle">/);
  assert.match(html, /src="\/assets\/itfti-sign-in\/handle-autocomplete\.js"/);
  const flowId = html.match(/name="flow_id" value="([^"]+)"/)?.[1];
  assert.ok(flowId);
  assert.notEqual(flowId, flow.flowId);
  const retried = await goToBluesky(t, me, { ...flow, flowId });
  await assertSignedIn(t, retried, await returnFromBluesky(t, me, retried.state), { allowProfileUpdates: true });
}));

test('a browser that never saw the Allow page is refused, and the right one can still finish', () => withServer(async (t) => {
  const starter = browser(t.clock);
  const flow = await startSignIn(t, starter);
  await assertRefused(t, await returnFromBluesky(t, browser(t.clock), flow.state), /didn’t start in this browser/);
  await assertSignedIn(t, flow, await returnFromBluesky(t, starter, flow.state));
}));

test('a browser with its own sign-in under way cannot finish someone else\'s', () => withServer(async (t) => {
  const starter = browser(t.clock);
  const other = browser(t.clock);
  const flow = await startSignIn(t, starter);
  await startSignIn(t, other);
  await assertRefused(t, await returnFromBluesky(t, other, flow.state), /didn’t start in this browser/);
}));

test('an expired MCP sign-in is refused', () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  t.clock.t += 11 * MINUTE;
  await assertRefused(t, await returnFromBluesky(t, me, flow.state), /has expired or already ended/);
}));

test('an expired MCP sign-in is refused after a newer one has cleared its record', () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  t.clock.t += 11 * MINUTE;
  await openConsent(t, me);
  await assertRefused(t, await returnFromBluesky(t, me, flow.state), /has expired or already ended/);
}));

test('a slow sign-in still works: each step has its own ten minutes', () => withServer(async (t) => {
  const me = browser(t.clock);
  const opened = await openConsent(t, me);
  t.clock.t += 8 * MINUTE;
  const allowed = await allow(t, me, opened);
  t.clock.t += 8 * MINUTE;
  const flow = await goToBluesky(t, me, allowed);
  t.clock.t += 8 * MINUTE;
  await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
}));

test('two MCP sign-ins at once in one browser both finish', () => withServer(async (t) => {
  const me = browser(t.clock);
  const openedOne = await openConsent(t, me);
  const openedTwo = await openConsent(t, me);
  const one = await goToBluesky(t, me, await allow(t, me, openedOne));
  const two = await goToBluesky(t, me, await allow(t, me, openedTwo));
  await assertSignedIn(t, two, await returnFromBluesky(t, me, two.state));
  await assertSignedIn(t, one, await returnFromBluesky(t, me, one.state));
}));

test('a finished return cannot be replayed', () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  await returnFromBluesky(t, me, flow.state);
  const replay = await returnFromBluesky(t, me, flow.state);
  assert.equal(replay.status, 400);
  assert.equal(replay.headers.get('location'), null);
  assert.deepEqual(browserSessions(replay), []);
  assert.equal(t.net.tokenCalls, 1);
}));

test('browser sign-in still works, also with an MCP sign-in under way', () => withServer(async (t) => {
  const me = browser(t.clock);
  await startSignIn(t, me);
  const query = new URLSearchParams({ return: '/confirm/abc', handle: PDS });
  const start = me.keep(await fetch(`${t.url}/auth/login?${query}`, { redirect: 'manual', headers: me.header('/auth/login') }));
  assert.equal(start.status, 302);
  const res = await returnFromBluesky(t, me, t.net.sentState);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/confirm/abc');
  const cookie = browserSessions(res)[0].split(';')[0];
  assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie } }), { did: USER });
}));
