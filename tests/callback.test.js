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
import { createProfileIndex } from '../src/index/profileIndex.js';
import { SERVER_SCOPE as SCOPE } from '../src/auth/scope.js';
import { did, listen, MCP_HEADERS, stubLogger } from './helpers.js';

const BASE = 'https://mcp.example.test';
const REDIRECT = 'http://127.0.0.1:9999/callback';
const PDS = 'https://pds.example.test';
const ISSUER = 'https://issuer.example.test';
const USER = did('a');
const MINUTE = 60 * 1000;
const RESOURCE = 'https://service.example.test/api/mcp';
const EXTERNAL_SCOPE = 'example:sign-in';

const json = (value) => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

// The account server. `sentState` is the state it was given; `tokenCalls` counts code exchanges.
function fakeNetwork() {
  const net = { sentState: null, pars: [], tokenCalls: 0, revocations: [] };
  net.fetch = async (input, init) => {
    const request = new Request(input, init);
    const profile = new URL(request.url);
    if (profile.origin + profile.pathname === 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile') {
      if (net.profileHandle === undefined) return new Response('{}', { status: 404 });
      return json({ did: profile.searchParams.get('actor'), handle: net.profileHandle });
    }
    switch (request.url) {
      case `${PDS}/.well-known/oauth-protected-resource`:
        return json({ resource: PDS, authorization_servers: [ISSUER] });
      case `${ISSUER}/.well-known/oauth-authorization-server`:
        return json({
          issuer: ISSUER, authorization_endpoint: `${ISSUER}/authorize`, token_endpoint: `${ISSUER}/token`,
          pushed_authorization_request_endpoint: `${ISSUER}/par`,
          ...(!net.noRevocationEndpoint && { revocation_endpoint: `${ISSUER}/revoke` }),
          token_endpoint_auth_methods_supported: ['private_key_jwt'],
          token_endpoint_auth_signing_alg_values_supported: ['ES256'],
          dpop_signing_alg_values_supported: ['ES256'], response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'], client_id_metadata_document_supported: true,
        });
      case `${ISSUER}/par`: {
        const params = new URLSearchParams(await request.text());
        net.pars.push(params);
        net.sentState = params.get('state');
        return json({ request_uri: 'urn:ietf:params:oauth:request_uri:fictional', expires_in: 60 });
      }
      case `${ISSUER}/token`: {
        const call = ++net.tokenCalls;
        await net.waitForToken?.();
        return json({
          token_type: 'DPoP', sub: USER, scope: net.returnedScope ?? net.pars.at(-1).get('scope'),
          expires_in: 3600, access_token: `fictional-access-${call}`, refresh_token: `fictional-refresh-${call}`,
        });
      }
      case `${ISSUER}/revoke`: {
        const params = new URLSearchParams(await request.text());
        net.revocations.push(params.get('token'));
        if (net.failRevocation) {
          return new Response('{"error":"temporary","error_description":"private-provider-error-detail"}', {
            status: 503, headers: { 'content-type': 'application/json' },
          });
        }
        return new Response();
      }
      case `${PDS}/xrpc/com.atproto.repo.getRecord`:
        return net.readRecord(request);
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

function throwawayKey(kid) {
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return Buffer.from(JSON.stringify({ ...jwk, kid, alg: 'ES256', use: 'sig' })).toString('base64');
}

async function withServer(fn, { external = false, ...overrides } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-callback-'));
  const logger = stubLogger();
  const net = fakeNetwork();
  const clock = { t: Date.now() };
  const privateKeyB64 = throwawayKey('test-key');
  const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger });
  const profileIndex = createProfileIndex({ store });
  const auth = await createAuth({
    store, logger, publicBaseUrl: BASE, jwtSecret: 'a-throwaway-secret-that-is-long-enough-for-tests',
    privateKeyB64,
    ...(external && { externalMcp: {
      resource: RESOURCE, scope: EXTERNAL_SCOPE, privateKeyB64: throwawayKey('external-test-key'),
      ...overrides,
      ...(overrides.privateKeyB64 === 'same-key' && { privateKeyB64 }),
    } }),
    fetch: net.fetch, lookup: async () => [{ address: '93.184.216.34', family: 4 }], now: () => clock.t,
  });
  const server = await listen(createApp({ auth, store, logger, identity: {}, profileIndex, publicBaseUrl: BASE }));
  try {
    await fn({ auth, net, clock, logger, url: `http://127.0.0.1:${server.address().port}` });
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

async function openConsent(t, who, { client, ...params } = {}) {
  client ??= await (await fetch(`${t.url}/mcp/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Test client' }),
  })).json();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const query = new URLSearchParams({
    response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: `state-${client.client_id}`,
    code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256',
    ...params,
  });
  const page = who.keep(await fetch(`${t.url}/mcp/authorize?${query}`, { headers: who.header('/mcp/authorize') }));
  assert.equal(page.status, 200);
  const csp = page.headers.get('content-security-policy');
  const html = await page.text();
  const consentId = html.match(/name="consent_id" value="([^"]+)"/)[1];
  return { client, verifier, consentId, html, query, csp };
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
  const handleHtml = await page.text();
  return { ...flow, flowId: handleHtml.match(/name="flow_id" value="([^"]+)"/)[1], handleHtml };
}

// The library resolves an account server address like a handle, without DNS.
async function goToBluesky(t, who, flow) {
  const res = await post(t, who, '/mcp/handle', { flow_id: flow.flowId, handle: PDS });
  assert.equal(res.status, 302);
  assert.ok(res.headers.get('location').startsWith(`${ISSUER}/authorize`));
  return { ...flow, state: t.net.sentState };
}

const startSignIn = async (t, who) => goToBluesky(t, who, await allow(t, who, await openConsent(t, who)));

async function startBrowserSignIn(t, who) {
  const query = new URLSearchParams({ return: '/confirm/abc', handle: PDS });
  const start = who.keep(await fetch(`${t.url}/auth/login?${query}`, { redirect: 'manual', headers: who.header('/auth/login') }));
  assert.equal(start.status, 302);
  return t.net.sentState;
}

const returnFromBluesky = (t, who, state, result = { code: 'fictional-code' }) =>
  fetch(`${t.url}/auth/callback?${new URLSearchParams({ iss: ISSUER, state, ...result })}`, {
    redirect: 'manual', headers: who.header('/auth/callback', { crossSite: true }),
  });

const browserSessions = (res) => res.headers.getSetCookie().filter((c) => c.startsWith(`${SESSION_COOKIE}=`));

async function assertRefused(t, res, message, tokenCalls = 0) {
  assert.equal(res.status, 400);
  assert.match(res.headers.get('content-type'), /^text\/html/);
  const html = await res.text();
  assert.match(html, message);
  assert.match(html, /Return to the app or page where you started sign-in/);
  assert.doesNotMatch(html, /name="flow_id"/);
  assert.equal(res.headers.get('location'), null);
  assert.deepEqual(browserSessions(res), []);
  assert.equal(t.net.tokenCalls, tokenCalls, 'the Bluesky code must not be exchanged');
}

function returnedCode(flow, res) {
  assert.equal(res.status, 302);
  const target = new URL(res.headers.get('location'));
  assert.equal(target.origin + target.pathname, REDIRECT);
  assert.equal(target.searchParams.get('state'), `state-${flow.client.client_id}`);
  assert.deepEqual(browserSessions(res), [], 'an MCP sign-in does not start a browser session');
  const code = target.searchParams.get('code');
  assert.ok(code);
  return code;
}

function token(t, client, params) {
  const body = new URLSearchParams(params);
  body.set('client_id', client.client_id);
  return fetch(`${t.url}/mcp/token`, { method: 'POST', body, redirect: 'manual' });
}

const exchange = (t, flow, code, params) => token(t, flow.client, {
  grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: flow.verifier, ...params,
});

const refresh = (t, client, refreshToken, params) =>
  token(t, client, { grant_type: 'refresh_token', refresh_token: refreshToken, ...params });

async function assertSignedIn(t, flow, res, { allowProfileUpdates = false } = {}) {
  const response = await exchange(t, flow, returnedCode(flow, res));
  assert.equal(response.status, 200);
  const tokens = await response.json();
  const ctx = t.auth.verifyMcpToken(tokens.access_token);
  assert.equal(ctx?.did, USER);
  assert.equal(ctx?.clientId, flow.client.client_id);
  assert.equal(t.auth.canPublishProfileUpdate(ctx), allowProfileUpdates);
  return tokens;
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
  // The handle typed before going to Bluesky is offered again.
  assert.match(html, new RegExp(`id="bluesky-handle"[^>]* value="${PDS.replace(/\./g, '\\.')}"`));
  assert.doesNotMatch(html, /placeholder=/);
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
  const [oneReturn, twoReturn] = await Promise.all([
    returnFromBluesky(t, me, one.state), returnFromBluesky(t, me, two.state),
  ]);
  await assertSignedIn(t, two, twoReturn);
  await assertSignedIn(t, one, oneReturn);
  assert.equal(t.net.revocations.length, 1, 'one grant has been superseded');
  assert.equal((await t.auth.signOut(USER)).remoteRevoked, true);
  assert.deepEqual([...t.net.revocations].sort(), ['fictional-refresh-1', 'fictional-refresh-2']);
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
  const state = await startBrowserSignIn(t, me);
  const res = await returnFromBluesky(t, me, state);
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/confirm/abc');
  const cookie = browserSessions(res)[0].split(';')[0];
  assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie } }), { did: USER });
}));

test('browser reauthorization retires the earlier MCP grant without signing the app out', () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  const tokens = await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
  const newer = await returnFromBluesky(t, me, await startBrowserSignIn(t, me));
  assert.equal(newer.status, 302);
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1']);
  assert.equal(t.auth.verifyMcpToken(tokens.access_token)?.did, USER);
  const cookie = browserSessions(newer)[0].split(';')[0];
  assert.equal(t.auth.getBrowserSession({ headers: { cookie } })?.did, USER);
  await fetch(`${t.url}/auth/logout`, { method: 'POST', headers: { cookie } });
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1'], 'browser-only logout does not revoke a grant');
  assert.deepEqual(await t.auth.signOut(USER), { remoteRevoked: true, remoteRevocation: 'acknowledged' });
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1', 'fictional-refresh-2']);
  assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
  assert.equal(await t.auth.restoreSession(USER), null);
}));

test('provider error and no revocation endpoint still allow full local sign-out', async () => {
  for (const expected of ['failed', 'unconfirmed']) {
    await withServer(async (t) => {
      t.net.noRevocationEndpoint = expected === 'unconfirmed';
      t.net.failRevocation = expected === 'failed';
      const me = browser(t.clock);
      const flow = await startSignIn(t, me);
      const tokens = await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
      const res = await fetch(`${t.url}/mcp`, {
        method: 'POST',
        headers: { ...MCP_HEADERS, 'content-type': 'application/json', authorization: `Bearer ${tokens.access_token}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'profile_sign_out', arguments: {} } }),
      });
      assert.equal(res.status, 200);
      const rpc = await res.json();
      const result = JSON.parse(rpc.result.content[0].text);
      assert.equal(result.signedOut, true);
      assert.equal(result.remoteRevoked, false);
      assert.equal(result.remoteRevocation, expected);
      assert.match(result.note, /not confirmed/);
      assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
      assert.equal((await refresh(t, flow.client, tokens.refresh_token)).status, 400);
      assert.equal(await t.auth.restoreSession(USER), null);
      assert.deepEqual(t.net.revocations, expected === 'failed' ? ['fictional-refresh-1'] : []);
      const logged = Object.values(t.logger.logs).flat().join('\n');
      assert.doesNotMatch(logged, /private-provider-error-detail|fictional-refresh|fictional-access/);
    });
  }
});

test('a rejected return and an unconfirmed cleanup leave the active sign-in usable', () => withServer(async (t) => {
  const me = browser(t.clock);
  const browserReturn = await returnFromBluesky(t, me, await startBrowserSignIn(t, me));
  const browserCookie = browserSessions(browserReturn)[0].split(';')[0];
  const lateState = await startBrowserSignIn(t, me);
  const denied = await returnFromBluesky(t, me, lateState, { error: 'access_denied' });
  assert.equal(denied.status, 400);
  assert.deepEqual(t.net.revocations, []);
  assert.ok(await t.auth.restoreSession(USER));

  const flow = await startSignIn(t, me);
  t.net.failRevocation = true;
  const tokens = await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1']);
  assert.equal(t.auth.getBrowserSession({ headers: { cookie: browserCookie } })?.did, USER);
  assert.ok(await t.auth.restoreSession(USER));

  t.net.failRevocation = false;
  assert.deepEqual(await t.auth.signOut(USER), { remoteRevoked: false, remoteRevocation: 'unconfirmed' });
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1', 'fictional-refresh-2']);
  assert.equal(t.auth.getBrowserSession({ headers: { cookie: browserCookie } }), null);
  assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
}));

test('a browser callback that overlaps full sign-out does not restore access', { timeout: 10_000 }, () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  const tokens = await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
  const state = await startBrowserSignIn(t, me);
  const began = Promise.withResolvers();
  const complete = Promise.withResolvers();
  t.net.waitForToken = () => {
    began.resolve();
    return complete.promise;
  };
  const pending = returnFromBluesky(t, me, state);
  await began.promise;
  let signedOut;
  try {
    signedOut = await t.auth.signOut(USER);
  } finally {
    complete.resolve();
  }
  const refused = await pending;
  assert.equal(signedOut.remoteRevoked, true);
  assert.equal(refused.status, 400);
  assert.deepEqual(browserSessions(refused), []);
  // Restore waits for the same per-account lock as rejected-grant cleanup.
  assert.equal(await t.auth.restoreSession(USER), null);
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1', 'fictional-refresh-2']);
  assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
}));

test('a stale restored session cannot retry with or discard the replacement grant', { timeout: 10_000 }, () => withServer(async (t) => {
  const me = browser(t.clock);
  const flow = await startSignIn(t, me);
  await assertSignedIn(t, flow, await returnFromBluesky(t, me, flow.state));
  const old = await t.auth.restoreSession(USER);
  const began = Promise.withResolvers();
  const release = Promise.withResolvers();
  const receivedAuth = [];
  t.net.readRecord = async (request) => {
    const authorization = request.headers.get('authorization');
    receivedAuth.push(authorization);
    if (authorization === 'DPoP fictional-access-1') {
      began.resolve();
      await release.promise;
      return new Response(null, { status: 401, headers: { 'www-authenticate': 'DPoP error="invalid_token"' } });
    }
    return json({ ok: true });
  };
  const staleRead = old.fetchHandler('/xrpc/com.atproto.repo.getRecord');
  await began.promise;
  try {
    const newer = await returnFromBluesky(t, me, await startBrowserSignIn(t, me));
    assert.equal(newer.status, 302);
  } finally {
    release.resolve();
  }
  assert.equal((await staleRead).status, 401);
  assert.equal(t.net.tokenCalls, 2, 'the stale request must not refresh the replacement grant');
  await old.signOut().catch(() => {});
  const current = await t.auth.restoreSession(USER);
  assert.equal((await current.fetchHandler('/xrpc/com.atproto.repo.getRecord')).status, 200);
  assert.deepEqual(receivedAuth, ['DPoP fictional-access-1', 'DPoP fictional-access-2']);
  assert.deepEqual(t.net.revocations, ['fictional-refresh-1']);
}));

const externalServer = (fn) => withServer(fn, { external: true });
const get = (t, route) => fetch(`${t.url}${route}`, { redirect: 'manual' });

function verifyExternal(jwt, jwk) {
  const [header, payload, signature] = jwt.split('.');
  assert.deepEqual(JSON.parse(Buffer.from(header, 'base64url')), { alg: 'ES256', typ: 'at+jwt', kid: jwk.kid });
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  assert.equal(crypto.verify('sha256', Buffer.from(`${header}.${payload}`),
    { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url')), true);
  return JSON.parse(Buffer.from(payload, 'base64url'));
}

test('external issuance publishes only the external public key and advertises its discovery URL', () => externalServer(async (t) => {
  const metadata = await (await get(t, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, BASE);
  assert.equal(metadata.jwks_uri, `${BASE}/.well-known/jwks.json`);
  assert.deepEqual(metadata.scopes_supported, [...SCOPE.split(' '), EXTERNAL_SCOPE]);
  const profileResource = await (await get(t, '/.well-known/oauth-protected-resource')).json();
  assert.deepEqual(profileResource.scopes_supported, SCOPE.split(' '));
  const { keys: [key] } = await (await get(t, '/.well-known/jwks.json')).json();
  assert.deepEqual(Object.keys(key).sort(), ['alg', 'crv', 'kid', 'kty', 'use', 'x', 'y']);
  assert.equal(key.kid, 'external-test-key');
  const upstream = await (await get(t, '/jwks.json')).json();
  assert.notEqual(key.x, upstream.keys[0].x);
  const profile = await (await get(t, '/client-metadata.json')).json();
  const identityOnly = await (await get(t, '/identity-client-metadata.json')).json();
  assert.equal(profile.scope, SCOPE);
  assert.equal(identityOnly.scope, 'atproto');
  assert.notEqual(profile.client_id, identityOnly.client_id);
  assert.equal(identityOnly.jwks_uri, profile.jwks_uri);
}));

test('disabled or malformed external configuration never advertises or issues external tokens', async () => {
  for (const options of [
    {}, { external: true, resource: 'http://service.example.test/mcp' },
    { external: true, resource: `${BASE}/MCP/?q=1` }, { external: true, scope: 'atproto' },
    { external: true, scope: 'example:sign-in\n' }, { external: true, scope: undefined },
    { external: true, privateKeyB64: 'invalid' }, { external: true, privateKeyB64: 'same-key' },
    { external: true, privateKeyB64: throwawayKey('k'.repeat(129)) },
  ]) {
    await withServer(async (t) => {
      const metadata = await (await get(t, '/.well-known/oauth-authorization-server')).json();
      assert.equal(metadata.jwks_uri, undefined);
      assert.deepEqual(metadata.scopes_supported, SCOPE.split(' '));
      assert.equal((await get(t, '/.well-known/jwks.json')).status, 404);
      assert.equal((await get(t, '/identity-client-metadata.json')).status, 404);
      const flow = await openConsent(t, browser(t.clock));
      flow.query.set('resource', RESOURCE);
      assert.deepEqual(await (await get(t, `/mcp/authorize?${flow.query}`)).json(), { error: 'invalid_target' });
      assert.equal(t.logger.logs.warn.some((line) => line.includes('External MCP token issuance is disabled')), !!options.external);
    }, options);
  }
});

test('identity-only consent and tokens cannot replace or use the profile grant on the same client', () => externalServer(async (t) => {
  const profileBrowser = browser(t.clock);
  const profile = await goToBluesky(t, profileBrowser, await allow(t, profileBrowser,
    await openConsent(t, profileBrowser, { resource: `${BASE}/mcp` }), { allowProfileUpdates: true }));
  const profileTokens = await assertSignedIn(t, profile, await returnFromBluesky(t, profileBrowser, profile.state), { allowProfileUpdates: true });

  const me = browser(t.clock);
  const opened = await openConsent(t, me, { client: profile.client, resource: RESOURCE });
  assert.match(opened.html, /Share your Bluesky identity/);
  assert.ok(opened.html.includes(RESOURCE));
  assert.match(opened.html, /account identifier \(DID\)/);
  assert.doesNotMatch(opened.html, /allow_profile_updates/);
  const allowed = await allow(t, me, opened, { allowProfileUpdates: true }); // forged publishing input
  assert.match(allowed.handleHtml, /gives no permission to publish/);
  const flow = await goToBluesky(t, me, allowed);
  assert.equal(t.net.pars.at(-1).get('scope'), 'atproto');
  assert.equal(t.net.pars.at(-1).get('client_id'), `${BASE}/identity-client-metadata.json`);
  await assertRefused(t, await returnFromBluesky(t, browser(t.clock), flow.state), /didn’t start in this browser/, 1);
  const code = returnedCode(flow, await returnFromBluesky(t, me, flow.state));
  const res = await exchange(t, flow, code, { resource: RESOURCE, scope: EXTERNAL_SCOPE });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const tokens = await res.json();
  assert.equal(tokens.scope, EXTERNAL_SCOPE);
  assert.equal(tokens.expires_in, 1800);
  const { keys: [key] } = await (await get(t, '/.well-known/jwks.json')).json();
  const claims = verifyExternal(tokens.access_token, key);
  const iat = Math.floor(t.clock.t / 1000);
  assert.ok(claims.jti);
  assert.deepEqual(claims, {
    iss: BASE, aud: RESOURCE, sub: USER, iat, exp: iat + 1800, jti: claims.jti, client_id: flow.client.client_id, scope: EXTERNAL_SCOPE,
  });
  for (const [bearer, status] of [[tokens.access_token, 401], [profileTokens.access_token, 200]]) {
    const reply = await fetch(`${t.url}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, authorization: `Bearer ${bearer}`, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
    });
    assert.equal(reply.status, status);
  }
  assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
  assert.equal(t.auth.canPublishProfileUpdate(t.auth.verifyMcpToken(profileTokens.access_token)), true);
  assert.equal((await (await t.auth.restoreSession(USER)).getTokenInfo()).scope, SCOPE);

  assert.equal((await refresh(t, flow.client, tokens.refresh_token)).status, 400);
  assert.equal((await refresh(t, flow.client, profileTokens.refresh_token, { resource: RESOURCE })).status, 400);
  const local = await refresh(t, flow.client, profileTokens.refresh_token, { resource: `${BASE}/mcp` });
  assert.equal(local.status, 200);
  assert.equal(t.auth.canPublishProfileUpdate(t.auth.verifyMcpToken((await local.json()).access_token)), true);
  const renewed = await refresh(t, flow.client, tokens.refresh_token, { resource: RESOURCE });
  assert.equal(renewed.status, 200);
  const newTokens = await renewed.json();
  assert.notEqual(verifyExternal(newTokens.access_token, key).jti, claims.jti);
  assert.equal((await refresh(t, flow.client, tokens.refresh_token, { resource: RESOURCE })).status, 400);
  await t.auth.signOut(USER);
  assert.equal((await refresh(t, flow.client, newTokens.refresh_token, { resource: RESOURCE })).status, 400);
}));

test('resource and scope mixups are refused at authorization, code exchange and refresh', () => externalServer(async (t) => {
  const me = browser(t.clock);
  const flow = await openConsent(t, me, { resource: RESOURCE, scope: EXTERNAL_SCOPE });
  for (const [resource, scope, error] of [
    [`${RESOURCE}/`, EXTERNAL_SCOPE, 'invalid_target'],
    [undefined, EXTERNAL_SCOPE, 'invalid_scope'],
    [RESOURCE, SCOPE, 'invalid_scope'],
    [RESOURCE, `${EXTERNAL_SCOPE} atproto`, 'invalid_scope'],
  ]) {
    const query = new URLSearchParams(flow.query);
    if (resource === undefined) query.delete('resource');
    else query.set('resource', resource);
    query.set('scope', scope);
    const res = await get(t, `/mcp/authorize?${query}`);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, error);
  }
  const duplicate = await get(t, `/mcp/authorize?${flow.query}&resource=${encodeURIComponent(RESOURCE)}`);
  assert.equal((await duplicate.json()).error, 'invalid_target');
  const withoutMethod = new URLSearchParams(flow.query);
  withoutMethod.delete('code_challenge_method');
  assert.equal((await (await get(t, `/mcp/authorize?${withoutMethod}`)).json()).error, 'invalid_request');

  async function exchangeFor(resource, params) {
    const opened = await openConsent(t, me, { client: flow.client, ...(resource && { resource }) });
    const allowed = await goToBluesky(t, me, await allow(t, me, opened));
    return exchange(t, allowed, returnedCode(allowed, await returnFromBluesky(t, me, allowed.state)), params);
  }

  for (const [resource, params, error] of [
    [RESOURCE, {}, 'invalid_target'],
    [RESOURCE, { resource: `${BASE}/mcp` }, 'invalid_target'],
    [undefined, { resource: RESOURCE }, 'invalid_target'],
    [RESOURCE, { resource: RESOURCE, scope: SCOPE }, 'invalid_scope'],
    [RESOURCE, { resource: RESOURCE, code_verifier: 'wrong-verifier' }, 'invalid_grant'],
  ]) {
    const res = await exchangeFor(resource, params);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, error);
  }
  const response = await exchangeFor(RESOURCE, { resource: RESOURCE });
  const tokens = await response.json();
  assert.equal(response.status, 200);
  for (const [params, error] of [
    [{ resource: `${RESOURCE}/` }, 'invalid_target'],
    [{ resource: RESOURCE, scope: SCOPE }, 'invalid_scope'],
  ]) {
    assert.equal((await (await refresh(t, flow.client, tokens.refresh_token, params)).json()).error, error);
  }
  const duplicateToken = await token(t, flow.client, [
    ['grant_type', 'refresh_token'], ['refresh_token', tokens.refresh_token], ['resource', RESOURCE], ['resource', RESOURCE],
  ]);
  assert.equal((await duplicateToken.json()).error, 'invalid_target');
  assert.equal((await refresh(t, flow.client, tokens.refresh_token, { resource: RESOURCE })).status, 200);
}));

test('a signed-in browser can share only the DID shown on the consent page', () => externalServer(async (t) => {
  const signedIn = browser(t.clock);
  const query = new URLSearchParams({ return: '/confirm/example', handle: PDS });
  signedIn.keep(await get(t, `/auth/login?${query}`));
  signedIn.keep(await returnFromBluesky(t, signedIn, t.net.sentState));
  // The page names the account by its handle, never by its DID.
  t.net.profileHandle = 'alice.example.test';
  const flow = await openConsent(t, signedIn, { resource: RESOURCE });
  assert.match(flow.html, /<strong>Signed in as:<\/strong> @alice\.example\.test/);
  assert.ok(!flow.html.includes(USER));
  t.net.profileHandle = undefined;
  const unnamed = await openConsent(t, signedIn, { resource: RESOURCE });
  assert.match(unnamed.html, /your handle couldn’t be read/);
  assert.ok(!unnamed.html.includes(USER));
  assert.match(flow.html, /Share this identity/);
  assert.equal(flow.csp.split('; ').at(-1), "form-action 'self' http://127.0.0.1:9999");
  const consent = await post(t, signedIn, '/mcp/consent', { consent_id: flow.consentId, decision: 'allow' });
  const response = await exchange(t, flow, returnedCode(flow, consent), { resource: RESOURCE });
  assert.equal(response.status, 200);
  assert.equal(t.net.pars.length, 1, 'the identity flow did not ask Bluesky for another grant');

  const stale = await openConsent(t, signedIn, { resource: RESOURCE });
  await post(t, signedIn, '/auth/logout', {});
  const refused = await post(t, signedIn, '/mcp/consent', { consent_id: stale.consentId, decision: 'allow' });
  assert.equal(refused.status, 400);
  assert.match(await refused.text(), /signed-in account changed/);
}));

test('hosted consent allows the selected callback without interpolating the raw URI into its policy', () => externalServer(async (t) => {
  const me = browser(t.clock);
  const cases = [
    [REDIRECT, 'http://127.0.0.1:9999'],
    ['https://callback.example.test/return?example=value', 'https://callback.example.test'],
    ['com.example.app://return', 'com.example.app:'],
    ['https://callback;example.test/return', ''],
  ];
  const client = await (await fetch(`${t.url}/mcp/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: cases.map(([uri]) => uri), client_name: 'Test client' }),
  })).json();
  for (const [uri, source] of cases) {
    const hosted = await openConsent(t, me, { client, redirect_uri: uri, resource: RESOURCE });
    assert.equal(hosted.csp.split('; ').at(-1), ["form-action 'self'", source].filter(Boolean).join(' '));
  }
  const profile = await openConsent(t, me, { client });
  assert.equal(profile.csp.split('; ').at(-1), "form-action 'self'");
}));

test('an upstream identity response with broader scope does not finish sign-in', () => externalServer(async (t) => {
  const me = browser(t.clock);
  const opened = await openConsent(t, me, { resource: RESOURCE });
  const flow = await goToBluesky(t, me, await allow(t, me, opened));
  t.net.returnedScope = SCOPE;
  const refused = await returnFromBluesky(t, me, flow.state);
  assert.equal(refused.status, 400);
  assert.equal(refused.headers.get('location'), null);
  assert.match(await refused.text(), /gives no permission to publish/);
  assert.equal(t.net.tokenCalls, 1);
}));

test('a failed browser sign-in offers to sign in again, an app sign-in does not', () => withServer(async (t) => {
  const me = browser(t.clock);
  const failed = await returnFromBluesky(t, me, await startBrowserSignIn(t, me), { error: 'access_denied' });
  assert.equal(failed.status, 400);
  const html = await failed.text();
  assert.match(html, /<title>Start sign-in again<\/title>/);
  assert.match(html, /Bluesky sign-in didn’t finish\./);
  assert.match(html, /<a href="\/auth\/login\?return=%2Fconfirm%2Fabc">Sign in again<\/a>/);
  const flow = await startSignIn(t, me);
  const elsewhere = await (await returnFromBluesky(t, browser(t.clock), flow.state)).text();
  assert.match(elsewhere, /<title>Start sign-in again<\/title>/);
  assert.doesNotMatch(elsewhere, /Sign in again<\/a>/);
}));
