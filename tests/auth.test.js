import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/index.js';
import { createStore } from '../src/store.js';
import { createAuth, createLock, bearerFrom, safeReturnPath, SESSION_COOKIE } from '../src/auth/index.js';
import { guardFetcher } from '../src/atproto/safeFetch.js';
import { signToken, verifyToken } from '../src/auth/jwt.js';
import { SERVER_SCOPE as SCOPE } from '../src/auth/scope.js';
import { escapeHtml } from '../src/html.js';
import { did, listen, stubLogger, MCP_HEADERS } from './helpers.js';

const BASE = 'https://mcp.example.test';
const SECRET = 'a-throwaway-secret-that-is-long-enough-for-tests';
const REDIRECT = 'http://127.0.0.1:9999/callback';
const MINUTE = 60 * 1000;
const DAY = 24 * 60 * MINUTE;
const USER = did('a');

function throwawayKey() {
  const jwk = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ format: 'jwk' });
  return Buffer.from(JSON.stringify({ ...jwk, kid: 'test-key', alg: 'ES256', use: 'sig' })).toString('base64');
}

const failingFetch = () => {
  throw new Error('network must not be used');
};

// A stand-in for the ATProto OAuth client: records authorize() calls, replays a scripted callback.
function fakeAtprotoClient() {
  const calls = { authorize: [], restore: [] };
  return {
    calls,
    callbackResult: null,
    restoreResult: null,
    async authorize(handle, options) {
      calls.authorize.push({ handle, ...options });
      return new URL('https://pds.example.test/oauth/authorize?request_uri=fake');
    },
    async callback() {
      return this.callbackResult;
    },
    async restore(d) {
      calls.restore.push(d);
      if (this.restoreResult instanceof Error) throw this.restoreResult;
      return this.restoreResult;
    },
  };
}

async function setup({ appDeps = {}, ...options } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-auth-'));
  const logger = stubLogger();
  const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger });
  const registered = [];
  const register = store.register;
  store.register = (name, map, opts) => {
    registered.push({ name, encrypted: opts?.encrypted === true });
    return register(name, map, opts);
  };
  const auth = await createAuth({
    store,
    publicBaseUrl: BASE,
    privateKeyB64: throwawayKey(),
    jwtSecret: SECRET,
    logger,
    fetch: failingFetch,
    ...options,
  });
  await store.load();
  const server = await listen(createApp({ auth, ...appDeps }));
  const url = `http://127.0.0.1:${server.address().port}`;
  const cleanup = async () => {
    server.close();
    server.closeAllConnections?.();
    store.stop();
    await fs.rm(dir, { recursive: true, force: true });
  };
  return { auth, store, logger, url, registered, cleanup };
}

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url');
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') };
};

async function register(url) {
  const res = await fetch(`${url}/mcp/register`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: 'Test client' }),
  });
  return { res, body: await res.json() };
}

function authorizeUrl(url, params) {
  return `${url}/mcp/authorize?${new URLSearchParams(params)}`;
}

// A same-origin browser POST: Origin set, plus the flow cookie when there is one.
const form = (params, { cookie, origin = BASE } = {}) => ({
  method: 'POST',
  redirect: 'manual',
  headers: {
    'content-type': 'application/x-www-form-urlencoded',
    ...(origin ? { origin } : {}),
    ...(cookie ? { cookie } : {}),
  },
  body: new URLSearchParams(params),
});

const flowCookie = (res) => res.headers.getSetCookie().find((c) => c.startsWith('__Host-itfti_mcp_flow=')).split(';')[0];

// Registers (unless a client is given) and continues from consent to the handle form.
async function openMcpHandle(t, { client: existing, state = 'client-state', consent = { decision: 'allow' } } = {}) {
  const client = existing || (await register(t.url)).body;
  const { verifier, challenge } = pkce();
  const page = await fetch(authorizeUrl(t.url, {
    response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state,
    code_challenge: challenge, code_challenge_method: 'S256',
  }));
  assert.equal(page.status, 200);
  const cookie = flowCookie(page);
  const consentId = (await page.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
  const allowed = await fetch(`${t.url}/mcp/consent`, form({ ...consent, consent_id: consentId }, { cookie }));
  assert.equal(allowed.status, 200);
  const handleHtml = await allowed.text();
  const flowId = handleHtml.match(/name="flow_id" value="([0-9a-f]+)"/)[1];
  return { client, verifier, challenge, consentId, flowId, cookie, handleHtml, handleHeaders: allowed.headers };
}

// Submits the handle form and returns the state the fake ATProto callback would carry.
async function startMcpFlow(t, fake, options) {
  const flow = await openMcpHandle(t, options);
  const res = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flow.flowId, handle: 'someone.example.test' }, { cookie: flow.cookie }));
  assert.equal(res.status, 302);
  const sent = fake.calls.authorize.at(-1);
  return { ...flow, internalState: sent.state, sent };
}

// Starts a browser sign-in and scripts the callback result for it.
async function startBrowserLogin(t, fake, returnPath = '/confirm') {
  const start = await fetch(`${t.url}/auth/login?${new URLSearchParams({ return: returnPath, handle: 'someone.example.test' })}`, { redirect: 'manual' });
  assert.equal(start.status, 302);
  const loginCookie = start.headers.get('set-cookie').split(';')[0];
  fake.callbackResult = { session: { did: USER }, state: fake.calls.authorize.at(-1).state };
  return { start, loginCookie };
}

const sessionCookie = (res) => res.headers.getSetCookie().find((c) => c.startsWith(`${SESSION_COOKIE}=`));

async function exchange(url, client, verifier, code, extra = {}) {
  return fetch(`${url}/mcp/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code', code, client_id: client.client_id, redirect_uri: REDIRECT, code_verifier: verifier, ...extra,
    }),
  });
}

test('startup makes no network calls and builds the OAuth client', async () => {
  let calls = 0;
  const t = await setup({ fetch: () => { calls++; throw new Error('network must not be used'); } });
  try {
    const client = await t.auth.getAtprotoClient();
    assert.ok(client);
    assert.equal(calls, 0);
    assert.equal(t.logger.logs.warn.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('every map goes through the store as encrypted', async () => {
  const t = await setup();
  try {
    const names = t.registered.map((r) => r.name).sort();
    assert.deepEqual(names, [
      'atproto-sessions', 'atproto-states', 'browser-sessions', 'mcp-auth-codes', 'mcp-clients', 'mcp-pending-auths', 'mcp-signed-out',
    ]);
    assert.ok(t.registered.every((r) => r.encrypted));
  } finally {
    await t.cleanup();
  }
});

test('client metadata and JWKS describe a confidential client with the profile scope only', async () => {
  const t = await setup();
  try {
    const meta = await (await fetch(`${t.url}/client-metadata.json`)).json();
    assert.equal(meta.client_id, `${BASE}/client-metadata.json`);
    assert.equal(meta.scope, SCOPE);
    assert.equal(meta.token_endpoint_auth_method, 'private_key_jwt');
    assert.equal(meta.token_endpoint_auth_signing_alg, 'ES256');
    assert.equal(meta.application_type, 'web');
    assert.equal(meta.dpop_bound_access_tokens, true);
    assert.deepEqual(meta.redirect_uris, [`${BASE}/auth/callback`]);
    assert.equal(meta.jwks_uri, `${BASE}/jwks.json`);
    const jwks = await (await fetch(`${t.url}/jwks.json`)).json();
    assert.equal(jwks.keys.length, 1);
    assert.equal(jwks.keys[0].kid, 'test-key');
    assert.equal(jwks.keys[0].d, undefined, 'the private key must not be published');
  } finally {
    await t.cleanup();
  }
});

test('well-known documents point at this origin and the profile and project scopes', async () => {
  const t = await setup();
  try {
    const resource = await (await fetch(`${t.url}/.well-known/oauth-protected-resource`)).json();
    assert.equal(resource.resource, `${BASE}/mcp`);
    assert.deepEqual(resource.authorization_servers, [BASE]);
    const server = await (await fetch(`${t.url}/.well-known/oauth-authorization-server`)).json();
    assert.equal(server.issuer, BASE);
    assert.equal(server.registration_endpoint, `${BASE}/mcp/register`);
    assert.deepEqual(server.scopes_supported, ['atproto', 'repo:org.itfti.profile', 'repo:org.itfti.project', 'repo:org.itfti.theoryOfChange', 'repo:org.itfti.funding', 'repo:org.itfti.contribution', 'repo:org.itfti.group', 'repo:org.itfti.supports']);
    assert.deepEqual(server.code_challenge_methods_supported, ['S256']);
  } finally {
    await t.cleanup();
  }
});

test('dynamic registration issues a client id and rejects bad redirect URIs', async () => {
  const t = await setup();
  try {
    const { res, body } = await register(t.url);
    assert.equal(res.status, 201);
    assert.match(body.client_id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(body.redirect_uris, [REDIRECT]);
    const long = `https://x.test/${'a'.repeat(2000)}`;
    const bads = [[], ['not a url'], [5], ['https://x.test/#frag'], ['javascript:alert(1)'], ['data:text/html,hi'],
      ['file:///etc/passwd'], ['http://evil.example.test/cb'], ['myapp:/cb'], ['https://u:p@x.test/'], [long],
      Array.from({ length: 6 }, (_, i) => `https://x.test/${i}`)];
    for (const bad of bads) {
      const r = await fetch(`${t.url}/mcp/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: bad }),
      });
      assert.equal(r.status, 400, JSON.stringify(bad).slice(0, 80));
    }
    for (const good of [['https://x.test/cb'], ['http://localhost:3000/cb'], ['http://[::1]:3000/cb'], ['com.example.app:/cb'],
      Array.from({ length: 5 }, (_, i) => `https://x.test/${i}`)]) {
      const r = await fetch(`${t.url}/mcp/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: good }),
      });
      assert.equal(r.status, 201, JSON.stringify(good).slice(0, 80));
    }
  } finally {
    await t.cleanup();
  }
});

test('/mcp/authorize rejects an unknown client, a mismatched redirect_uri and a missing code_challenge', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const { challenge } = pkce();
    const base = {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: challenge,
    };
    const get = (params) => fetch(authorizeUrl(t.url, params), { redirect: 'manual' });
    assert.equal((await get({ ...base, client_id: crypto.randomUUID() })).status, 404);
    assert.equal((await get({ ...base, redirect_uri: 'http://127.0.0.1:1/other' })).status, 400);
    const { code_challenge, ...noPkce } = base;
    assert.equal((await get(noPkce)).status, 400);
    assert.equal((await get({ ...base, code_challenge_method: 'plain' })).status, 400);
    // Valid parameters get the consent page, never the ATProto client.
    const page = await get(base);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Test client/);
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(fake.calls.authorize.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('authorize requests exactly the profile scope from the PDS', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { sent } = await startMcpFlow(t, fake);
    assert.equal(sent.scope, SCOPE);
    assert.equal(sent.handle, 'someone.example.test');
  } finally {
    await t.cleanup();
  }
});

test('code-for-token exchange with PKCE S256 yields a token that verifies', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const redirect = await t.auth.tryMcpCallback(internalState, USER);
    const target = new URL(redirect);
    assert.equal(target.origin + target.pathname, REDIRECT);
    assert.equal(target.searchParams.get('state'), 'client-state');
    const code = target.searchParams.get('code');
    assert.ok(code);

    // A wrong verifier burns the code.
    const wrong = await exchange(t.url, client, pkce().verifier, code);
    assert.equal(wrong.status, 400);
    assert.equal((await exchange(t.url, client, verifier, code)).status, 400, 'a code is single-use');

    const second = new URL(await t.auth.tryMcpCallback((await startMcpFlow(t, fake)).internalState, USER));
    assert.equal(second.searchParams.get('code') === code, false);
  } finally {
    await t.cleanup();
  }
});

test('a correct exchange returns bearer and refresh tokens bound to the signed-in DID', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    const res = await exchange(t.url, client, verifier, code);
    assert.equal(res.status, 200);
    const tokens = await res.json();
    assert.equal(tokens.token_type, 'Bearer');
    assert.deepEqual(t.auth.verifyMcpToken(tokens.access_token), { did: USER, clientId: client.client_id });
    const claims = verifyToken(SECRET, tokens.access_token);
    assert.equal(claims.iss, BASE);
    assert.equal(claims.aud, BASE);

    // The refresh grant rotates the refresh token.
    const refreshed = await fetch(`${t.url}/mcp/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }),
    });
    assert.equal(refreshed.status, 200);
    const again = await fetch(`${t.url}/mcp/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }),
    });
    assert.equal(again.status, 400, 'the old refresh token no longer works');
  } finally {
    await t.cleanup();
  }
});

test('profile publishing consent applies only to newly authorized tokens and revocation survives refresh', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    async function signIn(options) {
      const flow = await startMcpFlow(t, fake, options);
      const code = new URL(await t.auth.tryMcpCallback(flow.internalState, USER)).searchParams.get('code');
      const response = await exchange(t.url, flow.client, flow.verifier, code);
      assert.equal(response.status, 200);
      return { client: flow.client, handleHtml: flow.handleHtml, tokens: await response.json() };
    }
    const ordinary = await signIn();
    const verify = (tokens) => t.auth.verifyMcpToken(tokens.access_token);
    assert.match(ordinary.handleHtml, /After you sign in on Bluesky, you’ll return to the connected app\./);
    assert.match(ordinary.handleHtml, /<strong>Publishing approvals:<\/strong> You review and confirm updates in your browser\./);
    assert.equal(t.auth.canPublishProfileUpdate(verify(ordinary.tokens)), false);

    const checked = { decision: 'allow', allow_profile_updates: 'yes' };
    const granted = await signIn({ client: ordinary.client, consent: checked });
    const other = await signIn({ consent: { decision: 'allow_profile_updates' } });
    const legacy = verify(granted.tokens);
    assert.match(granted.handleHtml, /The connected app can publish updates to your existing profile\./);
    assert.equal(t.auth.canPublishProfileUpdate(legacy), true);
    assert.equal(t.auth.canPublishText(legacy), false);
    assert.equal(t.auth.canPublishProfileUpdate(verify(ordinary.tokens)), false, 'older access tokens cannot inherit a grant');

    const textConsent = { decision: 'allow', allow_text_publishing: 'yes' };
    const terminal = await signIn({ client: granted.client, consent: textConsent });
    const ctx = verify(terminal.tokens);
    assert.match(terminal.handleHtml, /can publish, change and remove your ItFtI records after you approve in the chat\. Some changes still come to this browser\./);
    assert.equal(t.auth.canPublishText(ctx), true);
    assert.equal(t.auth.canPublishText(legacy), false, 'a legacy token does not inherit the wider permission');
    assert.equal(t.auth.canPublishText(verify(other.tokens)), false, 'the other connection remains edit-only');

    const unfinished = await startMcpFlow(t, fake, { client: granted.client, consent: textConsent });
    const unfinishedCode = new URL(await t.auth.tryMcpCallback(unfinished.internalState, USER)).searchParams.get('code');
    const save = t.store.saveNow;
    t.store.saveNow = async () => false;
    assert.equal(await t.auth.revokeProfileUpdates(ctx), false, 'a failed save cannot report confirmed revocation');
    t.store.saveNow = save;
    assert.equal(await t.auth.revokeProfileUpdates(ctx), true);
    await t.store.load();
    assert.equal(t.auth.canPublishProfileUpdate(ctx), false, 'cached request context cannot write after revocation');
    assert.equal(t.auth.canPublishText(ctx), false);
    assert.equal(t.auth.canPublishProfileUpdate(verify(other.tokens)), true, 'the other connection keeps its grant');
    assert.equal((await exchange(t.url, unfinished.client, unfinished.verifier, unfinishedCode)).status, 400);

    const refreshed = await fetch(`${t.url}/mcp/token`, form({
      grant_type: 'refresh_token', client_id: terminal.client.client_id, refresh_token: terminal.tokens.refresh_token,
    }));
    assert.equal(refreshed.status, 200);
    const refreshedCtx = verify(await refreshed.json());
    assert.equal(refreshedCtx.did, USER);
    assert.equal(t.auth.canPublishProfileUpdate(refreshedCtx), false);
    assert.equal(t.auth.canPublishText(refreshedCtx), false);
  } finally {
    await t.cleanup();
  }
});

test('the two-choice consent grants chat approval, and the browser page stops it for every app', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    async function signIn(consent) {
      const flow = await startMcpFlow(t, fake, { consent });
      const code = new URL(await t.auth.tryMcpCallback(flow.internalState, USER)).searchParams.get('code');
      return t.auth.verifyMcpToken((await (await exchange(t.url, flow.client, flow.verifier, code)).json()).access_token);
    }
    const chat = await signIn({ decision: 'allow', approval: 'chat' });
    const browserOnly = await signIn({ decision: 'allow', approval: 'browser' });
    assert.equal(t.auth.canPublishText(chat), true);
    assert.equal(t.auth.canPublishText(browserOnly), false);

    const { loginCookie } = await startBrowserLogin(t, fake);
    const cb = await fetch(`${t.url}/auth/callback?code=x&state=y&iss=z`, { redirect: 'manual', headers: { cookie: loginCookie } });
    const cookie = sessionCookie(cb).split(';')[0];
    assert.equal((await fetch(`${t.url}/auth/chat-approval`, { redirect: 'manual' })).headers.get('location'), '/auth/login?return=/auth/chat-approval');
    const page = await (await fetch(`${t.url}/auth/chat-approval`, { headers: { cookie } })).text();
    assert.match(page, /<h1>Chat approval<\/h1>/);
    assert.match(page, /These apps can publish changes to your ItFtI records after you approve in the chat:/);
    assert.match(page, />Stop chat approval</);
    const refused = await fetch(`${t.url}/auth/chat-approval`, { method: 'POST', headers: { cookie, origin: 'https://elsewhere.example' } });
    assert.equal(refused.status, 403);
    assert.equal(t.auth.canPublishText(chat), true);
    const stopped = await (await fetch(`${t.url}/auth/chat-approval`, { method: 'POST', headers: { cookie, origin: BASE } })).text();
    assert.match(stopped, /Chat approval is off\. Every change now comes to this browser for approval\./);
    assert.equal(t.auth.canPublishText(chat), false);
    const after = await (await fetch(`${t.url}/auth/chat-approval`, { headers: { cookie } })).text();
    assert.match(after, /No connected app can publish in chat\./);
  } finally {
    await t.cleanup();
  }
});

test('a redirect_uri that differs at the token step is refused', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    const res = await exchange(t.url, client, verifier, code, { redirect_uri: 'http://127.0.0.1:1/other' });
    assert.equal(res.status, 400);
  } finally {
    await t.cleanup();
  }
});

test('a code exchange without a redirect_uri is refused', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    const res = await fetch(`${t.url}/mcp/token`, form({
      grant_type: 'authorization_code', code, client_id: client.client_id, code_verifier: verifier,
    }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'invalid_request');
    assert.equal((await exchange(t.url, client, verifier, code, { redirect_uri: '' })).status, 400, 'an empty one is refused too');
  } finally {
    await t.cleanup();
  }
});

test('a code works for five minutes and is refused after that', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.now() };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { body: client } = await register(t.url);
    for (const [age, status] of [[4 * MINUTE, 200], [6 * MINUTE, 400]]) {
      const flow = await startMcpFlow(t, fake, { client });
      const code = new URL(await t.auth.tryMcpCallback(flow.internalState, USER)).searchParams.get('code');
      clock.t += age;
      const res = await exchange(t.url, client, flow.verifier, code);
      assert.equal(res.status, status);
      if (status === 400) assert.equal((await res.json()).error, 'invalid_grant');
    }
  } finally {
    await t.cleanup();
  }
});

test('a refresh token works for 90 days and is refused after that', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.now() };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { body: client } = await register(t.url);
    const first = await (await signIn(t, fake, client, USER, 'one')).res.json();
    clock.t += 89 * DAY;
    const inTime = await refreshWith(t, client, first.refresh_token);
    assert.equal(inTime.status, 200);
    const second = await inTime.json();
    clock.t += 91 * DAY;
    const late = await refreshWith(t, client, second.refresh_token);
    assert.equal(late.status, 400);
    assert.equal((await late.json()).error, 'invalid_grant');
  } finally {
    await t.cleanup();
  }
});

test('a previously rotated refresh token ends its grant, while an unknown token does not', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const first = await (await signIn(t, fake, client, USER, 'one')).res.json();
    assert.equal((await refreshWith(t, client, 'unknown-test-token')).status, 400);
    const refreshed = await refreshWith(t, client, first.refresh_token);
    assert.equal(refreshed.status, 200);
    const second = await refreshed.json();
    assert.ok(t.auth.verifyMcpToken(second.access_token));
    assert.equal((await refreshWith(t, client, first.refresh_token)).status, 400);
    assert.equal((await refreshWith(t, client, second.refresh_token)).status, 400);
    assert.equal(t.auth.verifyMcpToken(first.access_token), null);
    assert.equal(t.auth.verifyMcpToken(second.access_token), null);
    const replacement = await (await signIn(t, fake, client, USER, 'new-grant')).res.json();
    assert.ok(t.auth.verifyMcpToken(replacement.access_token));
  } finally {
    await t.cleanup();
  }
});

test('PKCE rejects challenges outside the allowed alphabet or length', async () => {
  const t = await setup({ atprotoClient: fakeAtprotoClient() });
  try {
    const { body: client } = await register(t.url);
    for (const challenge of ['a'.repeat(42), 'a'.repeat(129), `${'a'.repeat(42)}=`, `${'a'.repeat(43)}\n`]) {
      const res = await fetch(authorizeUrl(t.url, {
        response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 'test',
        code_challenge: challenge, code_challenge_method: 'S256',
      }));
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'invalid_request');
    }
  } finally {
    await t.cleanup();
  }
});

test('tokens with the wrong issuer or audience are rejected', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    await exchange(t.url, client, verifier, code);
    const claims = { sub: USER, client_id: client.client_id, mcp_client_id: client.client_id };
    const good = signToken(SECRET, { ...claims, iss: BASE, aud: BASE });
    assert.ok(t.auth.verifyMcpToken(good));
    assert.equal(t.auth.verifyMcpToken(signToken(SECRET, { ...claims, iss: 'https://other.example.test', aud: BASE })), null);
    assert.equal(t.auth.verifyMcpToken(signToken(SECRET, { ...claims, iss: BASE, aud: 'https://other.example.test' })), null);
    assert.equal(t.auth.verifyMcpToken(signToken(SECRET, { ...claims, aud: BASE })), null, 'a missing issuer is wrong too');
    assert.equal(t.auth.verifyMcpToken(signToken('another-secret-of-sufficient-length-1234', { ...claims, iss: BASE, aud: BASE })), null);
    assert.equal(t.auth.verifyMcpToken(signToken(SECRET, { ...claims, iss: BASE, aud: BASE }, -10)), null);
    assert.equal(t.auth.verifyMcpToken('not-a-token'), null);
    assert.equal(t.auth.verifyMcpToken(undefined), null);
    assert.ok(t.logger.logs.warn.some((l) => /Invalid issuer/.test(l)));
    assert.ok(t.logger.logs.warn.some((l) => /Invalid audience/.test(l)));
  } finally {
    await t.cleanup();
  }
});

test('a valid token whose client registration is gone logs that reason', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client } = await startMcpFlow(t, fake);
    const lost = signToken(SECRET, {
      sub: USER, iss: BASE, aud: BASE, client_id: crypto.randomUUID(), mcp_client_id: crypto.randomUUID(),
    });
    assert.equal(t.auth.verifyMcpToken(lost), null);
    assert.ok(t.logger.logs.warn.some((l) => /no client registered/.test(l) && /registration lost/.test(l)));

    // Registered but never bound to a DID: a different reason.
    const unbound = signToken(SECRET, { sub: USER, iss: BASE, aud: BASE, client_id: client.client_id, mcp_client_id: client.client_id });
    assert.equal(t.auth.verifyMcpToken(unbound), null);
    assert.ok(t.logger.logs.warn.some((l) => /bound to no DID/.test(l)));
  } finally {
    await t.cleanup();
  }
});

test('a token for a different DID than the one bound to the client is rejected with the mismatch logged', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    assert.equal((await exchange(t.url, client, verifier, code)).status, 200);
    const other = did('b');
    const token = signToken(SECRET, { sub: other, iss: BASE, aud: BASE, client_id: client.client_id, mcp_client_id: client.client_id });
    assert.equal(t.auth.verifyMcpToken(token), null);
    assert.ok(t.logger.logs.warn.some((l) => l.includes(USER) && l.includes(other) && /mismatched/.test(l)));
  } finally {
    await t.cleanup();
  }
});

test('an unknown or expired MCP callback state is not an MCP flow', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    assert.equal(await t.auth.tryMcpCallback('nope', USER), null);
    assert.equal(await t.auth.tryMcpCallback(undefined, USER), null);
  } finally {
    await t.cleanup();
  }
});

test('/auth/login rejects an off-site return and shows the handle form for a good one', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    for (const bad of ['https://evil.example.test/', '//evil.example.test', '/\\evil.example.test', 'relative/path', '', 'javascript:alert(1)']) {
      const res = await fetch(`${t.url}/auth/login?${new URLSearchParams({ return: bad, handle: 'x.example.test' })}`, { redirect: 'manual' });
      assert.equal(res.status, 400, JSON.stringify(bad));
    }
    assert.equal(fake.calls.authorize.length, 0, 'no sign-in starts for a rejected return');
    const form = await fetch(`${t.url}/auth/login?return=${encodeURIComponent('/confirm?x=1')}`);
    assert.equal(form.status, 200);
    assert.match(await form.text(), /name="return" value="\/confirm\?x=1"/);
    const start = await fetch(`${t.url}/auth/login?return=/confirm&handle=someone.example.test`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    assert.equal(fake.calls.authorize.at(-1).scope, SCOPE);
  } finally {
    await t.cleanup();
  }
});

test('safeReturnPath accepts only same-site paths', () => {
  assert.equal(safeReturnPath('/a/b?c=d'), '/a/b?c=d');
  assert.equal(safeReturnPath('//x'), null);
  assert.equal(safeReturnPath('https://x'), null);
  assert.equal(safeReturnPath('/a\nb'), null);
  assert.equal(safeReturnPath(['/a']), null);
});

test('a failed browser sign-in start keeps the typed handle and return path for retry', async () => {
  const fake = fakeAtprotoClient();
  const authorize = fake.authorize;
  const attempts = [];
  fake.authorize = async (handle, options) => {
    attempts.push(handle);
    if (handle !== 'someone.example.test') throw new Error('private upstream diagnostic');
    return authorize(handle, options);
  };
  const t = await setup({ atprotoClient: fake });
  try {
    const returnPath = '/confirm/pending?note="><img src=x>&x=1';
    const submit = (handle) => fetch(`${t.url}/auth/login?${new URLSearchParams({ handle, return: returnPath })}`, { redirect: 'manual' });
    for (const typed of ['mistyped.example.test', '  @mistyped&"<example>.test  ']) {
      const failed = await submit(typed);
      assert.equal(failed.status, 400);
      assert.match(failed.headers.get('content-type'), /^text\/html/);
      const html = await failed.text();
      assert.match(html, /id="handle-error" class="field-error" role="alert">Couldn’t start Bluesky sign-in\. Check your handle and try again\./);
      assert.match(html, /aria-invalid="true"/);
      assert.match(html, /aria-describedby="handle-error bluesky-handle-example handle-search-status"/);
      assert.match(html, /<form method="GET" action="\/auth\/login">/);
      assert.ok(html.includes(`name="return" value="${escapeHtml(returnPath)}"`));
      assert.ok(html.includes(`value="${escapeHtml(typed)}"`));
      assert.match(html, /src="\/assets\/itfti-sign-in\/handle-autocomplete\.js"/);
      assert.doesNotMatch(html, /private upstream diagnostic|sign_in_failed|<img src=x>|<example>/);
      assert.doesNotMatch(failed.headers.get('content-security-policy'), /form-action/);
      assert.equal(failed.headers.get('cache-control'), 'no-store');
      assert.equal(failed.headers.get('set-cookie'), null);
    }
    assert.deepEqual(attempts, ['mistyped.example.test', 'mistyped&"<example>.test']);

    const retried = await submit('someone.example.test');
    assert.equal(retried.status, 302);
    fake.callbackResult = { session: { did: USER }, state: fake.calls.authorize.at(-1).state };
    const callback = await fetch(`${t.url}/auth/callback?code=x&state=y&iss=z`, {
      redirect: 'manual', headers: { cookie: retried.headers.get('set-cookie').split(';')[0] },
    });
    assert.equal(callback.status, 302);
    assert.equal(callback.headers.get('location'), encodeURI(returnPath));
  } finally {
    await t.cleanup();
  }
});

test('browser sign-in sets a hardened cookie and getBrowserSession reads it', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { loginCookie } = await startBrowserLogin(t, fake);
    const cb = await fetch(`${t.url}/auth/callback?code=x&state=y&iss=z`, { redirect: 'manual', headers: { cookie: loginCookie } });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/confirm');
    const setCookie = sessionCookie(cb);
    assert.match(setCookie, new RegExp(`^${SESSION_COOKIE}=`));
    assert.match(setCookie, /HttpOnly/i);
    assert.match(setCookie, /Secure/i);
    assert.match(setCookie, /SameSite=Lax/i);
    assert.match(setCookie, /Max-Age=2592000/i);
    const value = setCookie.split(';')[0];

    assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie: value } }), { did: USER });
    assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie: `other=1; ${value}` } }), { did: USER });
    assert.equal(t.auth.getBrowserSession({ headers: {} }), null);
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: `${SESSION_COOKIE}=${'0'.repeat(64)}` } }), null);
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: `${value}x` } }), null);
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: `${SESSION_COOKIE}=%E0%A4%A` } }), null);

    const out = await fetch(`${t.url}/auth/logout`, { method: 'POST', headers: { cookie: value } });
    assert.equal(out.status, 200);
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: value } }), null);
  } finally {
    await t.cleanup();
  }
});

test('a browser session older than 30 days is not accepted', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { loginCookie } = await startBrowserLogin(t, fake);
    const cb = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual', headers: { cookie: loginCookie } });
    const value = sessionCookie(cb).split(';')[0];
    assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie: value } }), { did: USER });
    clock.t += 31 * DAY;
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: value } }), null);
  } finally {
    await t.cleanup();
  }
});

// MCP sign-ins that should succeed are in callback.test.js, with the real ATProto library.
test('the callback refuses an MCP state that skipped the browser check, an unknown state and a denied sign-in', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    // The fake library saves no state, so the check before the exchange cannot run.
    const { internalState, cookie } = await startMcpFlow(t, fake);
    fake.callbackResult = { session: { did: USER }, state: internalState };
    const cb = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual', headers: { cookie } });
    assert.equal(cb.status, 400);
    assert.equal(cb.headers.get('location'), null);
    assert.equal(cb.headers.get('set-cookie'), null, 'it does not start a browser session either');

    fake.callbackResult = { session: { did: USER }, state: 'something-else' };
    assert.equal((await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual' })).status, 400);
    fake.callback = async () => {
      throw Object.assign(new Error('denied'), { name: 'OAuthCallbackError' });
    };
    assert.equal((await fetch(`${t.url}/auth/callback?error=access_denied`, { redirect: 'manual' })).status, 400);
  } finally {
    await t.cleanup();
  }
});

test('restoreSession returns the live session, or null (logging only the DID) when restoring fails', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    fake.restoreResult = { did: USER };
    assert.deepEqual(await t.auth.restoreSession(USER), { did: USER });
    fake.restoreResult = Object.assign(new Error('secret-token-value'), { name: 'TokenRefreshError' });
    assert.equal(await t.auth.restoreSession(USER), null);
    const warned = t.logger.logs.warn.join('\n');
    assert.match(warned, /TokenRefreshError/);
    assert.doesNotMatch(warned, /secret-token-value/);
  } finally {
    await t.cleanup();
  }
});

test('signOut without saved provider credentials reports unconfirmed revocation', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    assert.deepEqual(await t.auth.signOut(USER), { remoteRevoked: false, remoteRevocation: 'unconfirmed' });
    assert.deepEqual(fake.calls.restore, [], 'sign-out must not refresh a missing session');
  } finally {
    await t.cleanup();
  }
});

test('signOut ends the MCP client: refresh fails, and after the same account signs in again at once only the new token works', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState } = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(internalState, USER)).searchParams.get('code');
    const tokens = await (await exchange(t.url, client, verifier, code)).json();
    assert.ok(t.auth.verifyMcpToken(tokens.access_token));
    await t.auth.signOut(USER);
    assert.equal(t.auth.verifyMcpToken(tokens.access_token), null);
    const refresh = await fetch(`${t.url}/mcp/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: tokens.refresh_token }),
    });
    assert.equal(refresh.status, 400);
    const again = await startMcpFlow(t, fake, { client });
    const code2 = new URL(await t.auth.tryMcpCallback(again.internalState, USER)).searchParams.get('code');
    const fresh = await (await exchange(t.url, client, again.verifier, code2)).json();
    assert.deepEqual(t.auth.verifyMcpToken(fresh.access_token), { did: USER, clientId: client.client_id });
    // The client is bound to the same account again, so only the sign-out stamp rejects this one.
    assert.equal(t.auth.verifyMcpToken(tokens.access_token), null, 'the old token does not come back');
  } finally {
    await t.cleanup();
  }
});

test('createAuth refuses a missing key, an invalid key, a short secret and a bad origin', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-auth-'));
  try {
    const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger: stubLogger() });
    const ok = { store, publicBaseUrl: BASE, privateKeyB64: throwawayKey(), jwtSecret: SECRET };
    await assert.rejects(createAuth({ ...ok, privateKeyB64: undefined }), /ATPROTO_PRIVATE_KEY/);
    await assert.rejects(createAuth({ ...ok, privateKeyB64: Buffer.from('{"kty":"nope"}').toString('base64') }));
    await assert.rejects(createAuth({ ...ok, jwtSecret: 'short' }), /MCP_JWT_SECRET/);
    await assert.rejects(createAuth({ ...ok, publicBaseUrl: `${BASE}/path` }), /origin/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('a log of a full MCP flow never contains tokens, codes or verifiers', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, internalState, challenge } = await startMcpFlow(t, fake);
    const redirect = await t.auth.tryMcpCallback(internalState, USER);
    const code = new URL(redirect).searchParams.get('code');
    const tokens = await (await exchange(t.url, client, verifier, code)).json();
    const logged = Object.values(t.logger.logs).flat().join('\n');
    for (const secret of [code, verifier, challenge, tokens.access_token, tokens.refresh_token, internalState]) {
      assert.equal(logged.includes(secret), false);
    }
  } finally {
    await t.cleanup();
  }
});

test('a client already bound to one DID cannot be rebound by a second sign-in, and refresh stays with the first DID', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const first = await startMcpFlow(t, fake);
    const code1 = new URL(await t.auth.tryMcpCallback(first.internalState, USER)).searchParams.get('code');
    const tokens = await (await exchange(t.url, first.client, first.verifier, code1)).json();

    // Someone who knows the client_id signs in as a different account.
    const attacker = did('b');
    const second = await startMcpFlow(t, fake, { client: first.client });
    const code2 = new URL(await t.auth.tryMcpCallback(second.internalState, attacker)).searchParams.get('code');
    const refused = await exchange(t.url, first.client, second.verifier, code2);
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error, 'invalid_grant');
    assert.ok(t.logger.logs.warn.some((l) => l.includes(USER) && l.includes(attacker) && /refused a code/.test(l)));
    assert.equal(t.auth.verifyMcpToken(tokens.access_token)?.did, USER, 'the original binding is untouched');

    const refreshed = await (await fetch(`${t.url}/mcp/token`, form({
      grant_type: 'refresh_token', client_id: first.client.client_id, refresh_token: tokens.refresh_token,
    }))).json();
    assert.equal(t.auth.verifyMcpToken(refreshed.access_token)?.did, USER, 'refresh still mints for the first DID');
  } finally {
    await t.cleanup();
  }
});

test('the callback alone binds nothing: the DID is bound when the code is exchanged', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const flow = await startMcpFlow(t, fake);
    await t.auth.tryMcpCallback(flow.internalState, USER);
    const token = signToken(SECRET, { sub: USER, iss: BASE, aud: BASE, client_id: flow.client.client_id, mcp_client_id: flow.client.client_id });
    assert.equal(t.auth.verifyMcpToken(token), null);
    assert.ok(t.logger.logs.warn.some((l) => /bound to no DID/.test(l)));
  } finally {
    await t.cleanup();
  }
});

test('authorize alone never reaches the ATProto client, and consent ids are single-use and expire', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { body: client } = await register(t.url);
    const params = {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 'st', code_challenge: pkce().challenge,
    };
    let cookie;
    const idFrom = async () => {
      const res = await fetch(authorizeUrl(t.url, params));
      cookie = flowCookie(res);
      return (await res.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
    };

    // A handle in the authorize query is ignored: still only the consent page.
    const withHandle = await fetch(authorizeUrl(t.url, { ...params, handle: 'x.example.test' }), { redirect: 'manual' });
    assert.equal(withHandle.status, 200);
    assert.equal(fake.calls.authorize.length, 0);

    // Cancel ignores the checkbox and returns access_denied with the client's state.
    const denied = await fetch(`${t.url}/mcp/consent`, form({
      consent_id: await idFrom(), decision: 'deny', allow_profile_updates: 'yes',
    }, { cookie }));
    assert.equal(denied.status, 302);
    const target = new URL(denied.headers.get('location'));
    assert.equal(target.origin + target.pathname, REDIRECT);
    assert.equal(target.searchParams.get('error'), 'access_denied');
    assert.equal(target.searchParams.get('state'), 'st');
    assert.equal(fake.calls.authorize.length, 0);

    // A consent id works once.
    const id = await idFrom();
    assert.equal((await fetch(`${t.url}/mcp/consent`, form({ consent_id: id, decision: 'allow' }, { cookie }))).status, 200);
    assert.equal((await fetch(`${t.url}/mcp/consent`, form({ consent_id: id, decision: 'allow' }, { cookie }))).status, 400);

    // An expired one is refused.
    const stale = await idFrom();
    clock.t += 11 * MINUTE;
    assert.equal((await fetch(`${t.url}/mcp/consent`, form({ consent_id: stale, decision: 'allow' }, { cookie }))).status, 400);
    clock.t -= 11 * MINUTE;

    // Forged or missing ids, and skipping consent to the handle step, are refused.
    assert.equal((await fetch(`${t.url}/mcp/consent`, form({ consent_id: 'f'.repeat(32), decision: 'allow' }, { cookie }))).status, 400);
    assert.equal((await fetch(`${t.url}/mcp/consent`, form({ decision: 'allow' }, { cookie }))).status, 400);
    const skip = await fetch(`${t.url}/mcp/handle`, form({ flow_id: await idFrom(), handle: 'x.example.test' }, { cookie }));
    assert.equal(skip.status, 400, 'a consent id is not a handle-step id');
    assert.equal(fake.calls.authorize.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('Cancel on the handle page returns to the app and ends the flow without a handle', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { flowId, cookie, handleHtml } = await openMcpHandle(t, {
      state: 'cancelled',
      consent: { decision: 'allow', allow_profile_updates: 'yes' },
    });
    assert.match(handleHtml, /<button\b[^>]* name="decision" value="deny"[^>]*\bformnovalidate>Cancel<\/button>/);

    const response = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, decision: 'deny' }, { cookie }));
    assert.equal(response.status, 302);
    const target = new URL(response.headers.get('location'));
    assert.equal(target.origin + target.pathname, REDIRECT);
    assert.equal(target.searchParams.get('error'), 'access_denied');
    assert.equal(target.searchParams.get('state'), 'cancelled');
    assert.equal(target.searchParams.has('code'), false);

    const retry = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, handle: 'someone.example.test' }, { cookie }));
    assert.equal(retry.status, 400);
    assert.equal(fake.calls.authorize.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('Cancel wins if the handle submission is still waiting for Bluesky', async () => {
  const fake = fakeAtprotoClient();
  const authorizing = Promise.withResolvers();
  const finishAuthorization = Promise.withResolvers();
  const authorize = fake.authorize;
  fake.authorize = async (handle, options) => {
    authorizing.resolve();
    await finishAuthorization.promise;
    return authorize(handle, options);
  };
  const t = await setup({ atprotoClient: fake });
  try {
    const { flowId, cookie } = await openMcpHandle(t);
    const signingIn = fetch(`${t.url}/mcp/handle`, {
      ...form({ flow_id: flowId, handle: 'someone.example.test' }, { cookie }),
      signal: AbortSignal.timeout(3000),
    });
    const started = await Promise.race([
      authorizing.promise.then(() => true),
      signingIn.then(() => false),
    ]);
    assert.ok(started, 'the handle submission should reach authorization before it answers');

    const cancelled = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, decision: 'deny' }, { cookie }));
    assert.equal(cancelled.status, 302);
    assert.equal(new URL(cancelled.headers.get('location')).searchParams.get('error'), 'access_denied');
    finishAuthorization.resolve();
    assert.equal((await signingIn).status, 400);
    assert.equal(await t.auth.tryMcpCallback(fake.calls.authorize.at(-1).state, USER), null);
  } finally {
    finishAuthorization.resolve();
    await t.cleanup();
  }
});

test('handle errors offer a retry without changing the publishing choice', async () => {
  const fake = fakeAtprotoClient();
  const authorize = fake.authorize;
  fake.authorize = async (handle, options) => {
    if (handle === 'mistyped&example.test') throw new Error('upstream diagnostic');
    return authorize(handle, options);
  };
  const t = await setup({ atprotoClient: fake });
  try {
    const { client, verifier, flowId, cookie } = await openMcpHandle(t, {
      consent: { decision: 'allow', allow_profile_updates: 'yes' },
    });
    const submit = (handle) => fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, handle }, { cookie }));
    const blank = await submit(' @ ');
    assert.equal(blank.status, 400);
    assert.match(blank.headers.get('content-type'), /^text\/html/);
    const blankHtml = await blank.text();
    assert.match(blankHtml, /Enter your Bluesky handle to continue/);
    assert.match(blankHtml, /aria-describedby="handle-error bluesky-handle-example handle-search-status"/);
    assert.equal(fake.calls.authorize.length, 0);

    const failed = await submit('mistyped&example.test');
    assert.equal(failed.status, 400);
    const html = await failed.text();
    assert.match(html, /Check your handle and try again/);
    assert.match(html, /src="\/assets\/itfti-sign-in\/handle-autocomplete\.js"/);
    assert.match(html, /value="mistyped&amp;example\.test"/);
    assert.match(html, /The connected app can publish updates/);
    assert.ok(html.includes(`name="flow_id" value="${flowId}"`));
    assert.match(html, /<button type="submit">Sign in with Bluesky<\/button>/);
    assert.doesNotMatch(html, /upstream diagnostic/);

    assert.equal((await submit('someone.example.test')).status, 302);
    const code = new URL(await t.auth.tryMcpCallback(fake.calls.authorize.at(-1).state, USER)).searchParams.get('code');
    const tokens = await exchange(t.url, client, verifier, code);
    assert.equal(tokens.status, 200);
    const ctx = t.auth.verifyMcpToken((await tokens.json()).access_token);
    assert.equal(t.auth.canPublishProfileUpdate(ctx), true);
  } finally {
    await t.cleanup();
  }
});

test('an expired handle form asks people to restart from their app', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { flowId, cookie } = await openMcpHandle(t);
    clock.t += 11 * MINUTE;
    const res = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, handle: 'someone.example.test' }, { cookie }));
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /^text\/html/);
    const html = await res.text();
    assert.match(html, /Start sign-in again/);
    assert.match(html, /Return to the app or page where you started sign-in/);
    assert.doesNotMatch(html, /name="flow_id"/);
    assert.equal(fake.calls.authorize.length, 0);
  } finally {
    await t.cleanup();
  }
});

test('the consent page shows an unchecked publishing choice, Continue, and Cancel', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const reg = await fetch(`${t.url}/mcp/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: ['https://app.example.test/cb'], client_name: '<script>alert(1)</script>' }),
    });
    const client = await reg.json();
    const html = await (await fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: 'https://app.example.test/cb', state: 's', code_challenge: pkce().challenge,
    }))).text();
    assert.doesNotMatch(html, /<script>alert/);
    assert.match(html, /&lt;script&gt;/);
    assert.match(html, /app\.example\.test/);
    // Two choices: this browser (the default) or chat, each saying what it means.
    assert.match(html, /<legend>Where do you want to approve changes to your ItFtI records\?<\/legend>/);
    assert.match(html, /<input type="radio" name="approval" value="browser" checked[^>]*>\s*<span>In this browser/);
    assert.match(html, /<input type="radio" name="approval" value="chat"[^>]*>\s*<span>In /);
    assert.match(html, /ItFtI can’t check that it does\. New theory-of-change diagrams and moving a page to another account always come to this browser\./);
    assert.match(html, /Bluesky sign-in asks for access to your profile, projects, theories of change, funding entries, your parts in projects, your guild and the projects your guild supports\./);
    assert.match(html, /open mcp\.itfti\.org\/auth\/chat-approval in this browser/);
    const buttons = [...html.matchAll(/<button\b[^>]* name="decision" value="([^"]+)"[^>]*>([^<]+)<\/button>/g)];
    assert.deepEqual(buttons.map(([, value, label]) => [value, label]), [['allow', 'Continue'], ['deny', 'Cancel']]);
  } finally {
    await t.cleanup();
  }
});

test('a browser callback without the matching pre-login cookie is refused', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { loginCookie } = await startBrowserLogin(t, fake);
    assert.match(loginCookie, /^__Host-itfti_login_[A-Za-z0-9_-]{22}=/);
    for (const headers of [{}, { cookie: 'itfti_login=wrong' }]) {
      const cb = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual', headers });
      assert.equal(cb.status, 400);
      assert.equal((cb.headers.get('set-cookie') || '').includes(`${SESSION_COOKIE}=`), false);
    }
    const ok = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual', headers: { cookie: loginCookie } });
    assert.equal(ok.status, 302);
  } finally {
    await t.cleanup();
  }
});

test('two browser sign-ins keep separate nonces and replacing a session retires the previous cookie', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const first = await startBrowserLogin(t, fake, '/first');
    const firstResult = fake.callbackResult;
    const second = await startBrowserLogin(t, fake, '/second');
    assert.notEqual(first.loginCookie.split('=')[0], second.loginCookie.split('=')[0]);
    const cookies = `${first.loginCookie}; ${second.loginCookie}`;
    const complete = (cookie) => fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual', headers: { cookie } });
    const secondDone = await complete(cookies);
    assert.equal(secondDone.headers.get('location'), '/second');
    const retired = sessionCookie(secondDone).split(';')[0];
    fake.callbackResult = { ...firstResult, session: { did: did('b') } };
    const firstDone = await complete(`${first.loginCookie}; ${retired}`);
    assert.equal(firstDone.headers.get('location'), '/first');
    const current = sessionCookie(firstDone).split(';')[0];
    assert.equal(t.auth.getBrowserSession({ headers: { cookie: retired } }), null);
    assert.deepEqual(t.auth.getBrowserSession({ headers: { cookie: current } }), { did: did('b') });
  } finally {
    await t.cleanup();
  }
});

test('the pre-login cookie is HttpOnly, Secure, SameSite=Lax and short-lived', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { start } = await startBrowserLogin(t, fake);
    const c = start.headers.get('set-cookie');
    assert.match(c, /HttpOnly/i);
    assert.match(c, /Secure/i);
    assert.match(c, /SameSite=Lax/i);
    assert.match(c, /Max-Age=600/i);
  } finally {
    await t.cleanup();
  }
});

test('the OAuth client refuses private destinations: IP-number entryways, hosts resolving to loopback, and Request inputs', async () => {
  let reached = 0;
  const lookup = async (host) => (host === 'sneaky.example.test' ? [{ address: '127.0.0.1', family: 4 }] : [{ address: '93.184.216.34', family: 4 }]);
  const t = await setup({ fetch: () => { reached++; throw new Error('must not be reached'); }, lookup });
  try {
    for (const entryway of ['https://10.0.0.1', 'https://sneaky.example.test']) {
      const res = await fetch(`${t.url}/auth/login?${new URLSearchParams({ return: '/x', handle: entryway })}`, { redirect: 'manual' });
      assert.equal(res.status, 400, entryway);
    }
    assert.equal(reached, 0, 'no request left the guard');
  } finally {
    await t.cleanup();
  }

  const guarded = guardFetcher(async () => new Response('ok'), lookup);
  await assert.rejects(guarded(new Request('https://sneaky.example.test/x')), /not a public server/);
  await assert.rejects(guarded(new Request('https://10.0.0.1/x')), /IP number/);
  await assert.rejects(guarded(new Request('http://example.test/x')), /https/);
  assert.equal(await (await guarded(new Request('https://example.test/x'))).text(), 'ok');
});

test('per-IP rate limits apply to registration, the authorize flow and browser login', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake, rateLimits: { register: 2, flow: 2, login: 2 } });
  try {
    const statuses = [];
    for (let i = 0; i < 3; i++) statuses.push((await register(t.url)).res.status);
    assert.deepEqual(statuses, [201, 201, 429]);
    const flow = [];
    for (let i = 0; i < 3; i++) flow.push((await fetch(`${t.url}/mcp/authorize`)).status);
    assert.deepEqual(flow, [400, 400, 429]);
    const login = [];
    for (let i = 0; i < 3; i++) login.push((await fetch(`${t.url}/auth/login`)).status);
    assert.deepEqual(login, [200, 200, 429]);
    // A browser gets a page, not JSON. A caller that asks for JSON still gets JSON.
    const page = await fetch(`${t.url}/auth/login`, { headers: { accept: 'text/html,application/xhtml+xml,*/*;q=0.8' } });
    assert.equal(page.status, 429);
    assert.match(page.headers.get('content-type'), /^text\/html/);
    assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
    const html = await page.text();
    assert.match(html, /<title>Too many sign-ins<\/title>/);
    assert.match(html, /<h1>Too many sign-ins<\/h1>/);
    assert.match(html, /Too many sign-in attempts from this network\. Wait a few minutes, then try again\./);
    const api = await fetch(`${t.url}/auth/login`, { headers: { accept: 'application/json' } });
    assert.equal(api.status, 429);
    assert.deepEqual(await api.json(), { error: 'rate_limited' });
    const registration = await register(t.url);
    assert.deepEqual(registration.body, { error: 'rate_limited' });
  } finally {
    await t.cleanup();
  }
});

test('clients that never signed in are evicted after 24 hours, and bound clients once their refresh token lapses', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  const start = clock.t;
  try {
    const { body: stale } = await register(t.url);
    const bound = await startMcpFlow(t, fake);
    const code = new URL(await t.auth.tryMcpCallback(bound.internalState, USER)).searchParams.get('code');
    assert.equal((await exchange(t.url, bound.client, bound.verifier, code)).status, 200);
    const probe = (client) => fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    })).then((r) => r.status);

    clock.t = start + 23 * 60 * MINUTE;
    await register(t.url);
    assert.equal(await probe(stale), 200, 'not yet 24 hours');

    clock.t = start + 25 * 60 * MINUTE;
    await register(t.url);
    assert.equal(await probe(stale), 404, 'unbound for over 24 hours');
    assert.equal(await probe(bound.client), 200, 'a bound client with a live refresh token stays');

    clock.t = start + 91 * DAY;
    await register(t.url);
    assert.equal(await probe(bound.client), 404, 'its refresh token has expired');
  } finally {
    await t.cleanup();
  }
});

test('a waiter on the lock does not inherit the holder rejection', async () => {
  const lock = createLock();
  const unhandled = [];
  const onUnhandled = (e) => unhandled.push(e);
  process.on('unhandledRejection', onUnhandled);
  try {
    const holder = lock('k', async () => {
      await new Promise((r) => setTimeout(r, 20));
      throw new Error('holder failed');
    });
    const waiter = lock('k', async () => 'waiter ran');
    await assert.rejects(holder, /holder failed/);
    assert.equal(await waiter, 'waiter ran');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(unhandled, []);
    assert.equal(await lock('k', async () => 'again'), 'again');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('bearerFrom reads only the Authorization header', () => {
  assert.equal(bearerFrom({ headers: { authorization: 'Bearer abc' } }), 'abc');
  assert.equal(bearerFrom({ headers: { authorization: 'bearer abc' } }), 'abc');
  assert.equal(bearerFrom({ headers: { authorization: 'BEARER abc' } }), 'abc');
  assert.equal(bearerFrom({ headers: { authorization: 'Bearer ' } }), null);
  assert.equal(bearerFrom({ headers: {}, query: { access_token: 'abc' } }), null);
  assert.equal(bearerFrom(undefined), null);
});

test('consent and handle POSTs are bound to the browser that loaded the page and to our origin', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const params = {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    };
    const open = async () => {
      const res = await fetch(authorizeUrl(t.url, params));
      const set = res.headers.getSetCookie().find((c) => c.startsWith('__Host-itfti_mcp_flow='));
      return { cookie: set.split(';')[0], set, id: (await res.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1] };
    };
    const jarA = await open();
    assert.match(jarA.set, /HttpOnly/i);
    assert.match(jarA.set, /Secure/i);
    assert.match(jarA.set, /SameSite=Lax/i);
    // Browsers drop a __Host- cookie unless it is Secure, has Path=/ and has no Domain.
    assert.match(jarA.set, /Path=\/(;|$)/i);
    assert.doesNotMatch(jarA.set, /Domain=/i);
    const post = (path, p, opts) => fetch(`${t.url}${path}`, form(p, opts));
    const allow = { consent_id: jarA.id, decision: 'allow' };

    // No cookie, wrong cookie, foreign Origin, no Origin at all: all refused, and the id is not burned.
    assert.equal((await post('/mcp/consent', allow, {})).status, 400);
    assert.equal((await post('/mcp/consent', allow, { cookie: '__Host-itfti_mcp_flow=wrong' })).status, 400);
    assert.equal((await post('/mcp/consent', allow, { cookie: jarA.cookie, origin: 'https://evil.example.test' })).status, 403);
    assert.equal((await post('/mcp/consent', allow, { cookie: jarA.cookie, origin: null })).status, 403);
    const metaOnly = form(allow, { cookie: jarA.cookie, origin: null });
    metaOnly.headers['sec-fetch-site'] = 'same-origin';
    assert.equal((await fetch(`${t.url}/mcp/consent`, metaOnly)).status, 200, 'same-origin fetch metadata stands in for a missing Origin');

    // The attacker's server-side jar B gets a flow id; the victim's jar cannot use it, nor can a request without jar B.
    const jarB = await open();
    const allowedB = await post('/mcp/consent', { consent_id: jarB.id, decision: 'allow' }, { cookie: jarB.cookie });
    assert.equal(allowedB.status, 200);
    const flowB = (await allowedB.text()).match(/name="flow_id" value="([0-9a-f]+)"/)[1];
    const victim = { flow_id: flowB, handle: 'victim.example.test' };
    assert.equal((await post('/mcp/handle', victim, { cookie: jarA.cookie })).status, 400);
    assert.equal((await post('/mcp/handle', victim, {})).status, 400);
    assert.equal((await post('/mcp/handle', victim, { cookie: jarB.cookie, origin: 'https://evil.example.test' })).status, 403);
    assert.equal((await post('/mcp/handle', victim, { cookie: jarB.cookie, origin: null })).status, 403);
    assert.equal(fake.calls.authorize.length, 0, 'no refused request reached the ATProto client');

    // The legitimate holder of jar B still can.
    assert.equal((await post('/mcp/handle', { flow_id: flowB, handle: 'me.example.test' }, { cookie: jarB.cookie })).status, 302);
    assert.equal(fake.calls.authorize.length, 1);
  } finally {
    await t.cleanup();
  }
});

test('the consent page names a private-use scheme in full and an unnamed client as such', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const reg = await fetch(`${t.url}/mcp/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: ['com.evil.app://claude.ai/cb'] }),
    });
    const client = await reg.json();
    const html = await (await fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: 'com.evil.app://claude.ai/cb', state: 's', code_challenge: pkce().challenge,
    }))).text();
    assert.match(html, /<strong>com\.evil\.app:\/\/claude\.ai<\/strong>/);
    assert.match(html, /<strong>an unnamed app<\/strong>/);
    assert.doesNotMatch(html, /undefined/);
  } finally {
    await t.cleanup();
  }
});

test('the consent page shows a client whose name is only spaces as an unnamed app', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const reg = await fetch(`${t.url}/mcp/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: ' 	  ' }),
    });
    const html = await (await fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: (await reg.json()).client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    }))).text();
    assert.match(html, /<strong>an unnamed app<\/strong>/);
  } finally {
    await t.cleanup();
  }
});

test('Origin: null is accepted only with same-origin fetch metadata, and the pages send Referrer-Policy same-origin', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const params = {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    };
    const open = async () => {
      const res = await fetch(authorizeUrl(t.url, params));
      return { res, cookie: flowCookie(res), id: (await res.clone().text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1] };
    };
    const first = await open();
    assert.equal(first.res.headers.get('referrer-policy'), 'same-origin');
    const send = (id, cookie, site) => {
      const init = form({ consent_id: id, decision: 'allow' }, { cookie, origin: 'null' });
      if (site) init.headers['sec-fetch-site'] = site;
      return fetch(`${t.url}/mcp/consent`, init);
    };
    assert.equal((await send(first.id, first.cookie, 'cross-site')).status, 403);
    assert.equal((await send(first.id, first.cookie, 'same-site')).status, 403);
    assert.equal((await send(first.id, first.cookie, undefined)).status, 403);
    const ok = await send(first.id, first.cookie, 'same-origin');
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('referrer-policy'), 'same-origin');
    const flowId = (await ok.text()).match(/name="flow_id" value="([0-9a-f]+)"/)[1];
    const handle = form({ flow_id: flowId, handle: 'me.example.test' }, { cookie: first.cookie, origin: 'null' });
    handle.headers['sec-fetch-site'] = 'same-origin';
    assert.equal((await fetch(`${t.url}/mcp/handle`, handle)).status, 302);
  } finally {
    await t.cleanup();
  }
});

test('two concurrent flows in one browser both complete consent', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const params = (state) => ({
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state, code_challenge: pkce().challenge,
    });
    const first = await fetch(authorizeUrl(t.url, params('one')));
    const jar = flowCookie(first);
    const idOne = (await first.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
    // The second authorize arrives with the same browser's cookie.
    const second = await fetch(authorizeUrl(t.url, params('two')), { headers: { cookie: jar } });
    assert.equal(flowCookie(second), jar, 'the cookie value is reused, not replaced');
    const idTwo = (await second.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
    for (const id of [idTwo, idOne]) {
      const res = await fetch(`${t.url}/mcp/consent`, form({ consent_id: id, decision: 'allow' }, { cookie: jar }));
      assert.equal(res.status, 200);
    }
    // A cookie that is not ours in format is replaced, not adopted.
    const odd = await fetch(authorizeUrl(t.url, params('three')), { headers: { cookie: '__Host-itfti_mcp_flow=short' } });
    assert.notEqual(flowCookie(odd), '__Host-itfti_mcp_flow=short');
  } finally {
    await t.cleanup();
  }
});

// Walks a full sign-in for `account` on `client` and returns the response.
async function signIn(t, fake, client, account, state) {
  const flow = await startMcpFlow(t, fake, { client, state });
  const code = new URL(await t.auth.tryMcpCallback(flow.internalState, account)).searchParams.get('code');
  const res = await exchange(t.url, client, flow.verifier, code);
  return { res, flow, code };
}

const refreshWith = (t, client, refreshToken) =>
  fetch(`${t.url}/mcp/token`, form({ grant_type: 'refresh_token', client_id: client.client_id, refresh_token: refreshToken }));

const forgedToken = (client, sub = USER) =>
  signToken(SECRET, { sub, iss: BASE, aud: BASE, client_id: client.client_id, mcp_client_id: client.client_id });

test('after sign-out a different account can sign in on the same client; the first account tokens stay dead', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const other = did('b');
    const first = await (await signIn(t, fake, client, USER, 'one')).res.json();
    assert.equal(t.auth.verifyMcpToken(first.access_token)?.did, USER);

    await t.auth.signOut(USER);
    assert.equal(t.auth.verifyMcpToken(first.access_token), null);
    assert.equal((await refreshWith(t, client, first.refresh_token)).status, 400);

    const second = await signIn(t, fake, client, other, 'two');
    assert.equal(second.res.status, 200);
    const tokens = await second.res.json();
    assert.deepEqual(t.auth.verifyMcpToken(tokens.access_token), { did: other, clientId: client.client_id });
    assert.equal(t.auth.verifyMcpToken(first.access_token), null, 'the old token does not come back');
    const refreshed = await (await refreshWith(t, client, tokens.refresh_token)).json();
    assert.equal(t.auth.verifyMcpToken(refreshed.access_token)?.did, other);
  } finally {
    await t.cleanup();
  }
});

test('without a sign-out a different account is still refused on a bound client', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    await signIn(t, fake, client, USER, 'one');
    const refused = await signIn(t, fake, client, did('b'), 'two');
    assert.equal(refused.res.status, 400);
    assert.equal((await refused.res.json()).error, 'invalid_grant');
    // Signing out some other account changes nothing for this client.
    await t.auth.signOut(did('c'));
    assert.equal((await signIn(t, fake, client, did('b'), 'three')).res.status, 400);
  } finally {
    await t.cleanup();
  }
});

test('a code issued before a sign-out cannot be exchanged after it', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    await signIn(t, fake, client, USER, 'one');
    // One code for the same account and one for another account, both issued, neither exchanged.
    const sameFlow = await startMcpFlow(t, fake, { client, state: 'two' });
    const sameCode = new URL(await t.auth.tryMcpCallback(sameFlow.internalState, USER)).searchParams.get('code');
    const otherFlow = await startMcpFlow(t, fake, { client, state: 'three' });
    const otherCode = new URL(await t.auth.tryMcpCallback(otherFlow.internalState, did('b'))).searchParams.get('code');
    // A flow that has not reached the callback yet.
    const lateFlow = await startMcpFlow(t, fake, { client, state: 'four' });

    await t.auth.signOut(USER);

    for (const [code, verifier] of [[sameCode, sameFlow.verifier], [otherCode, otherFlow.verifier]]) {
      const res = await exchange(t.url, client, verifier, code);
      assert.equal(res.status, 400);
      assert.equal((await res.json()).error, 'invalid_grant');
    }
    assert.equal(await t.auth.tryMcpCallback(lateFlow.internalState, USER), null, 'a pending flow of the signed-out client is gone');
    assert.equal(t.auth.verifyMcpToken(forgedToken(client)), null);
  } finally {
    await t.cleanup();
  }
});

test('a sign-out closes an earlier flow for that DID even on an unbound client', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const earlier = await startMcpFlow(t, fake);
    const another = await startMcpFlow(t, fake);
    await t.auth.signOut(USER);
    const refused = new URL(t.auth.tryMcpCallback(earlier.internalState, USER));
    assert.equal(refused.searchParams.get('error'), 'access_denied');
    assert.equal(refused.searchParams.has('code'), false);
    assert.ok(new URL(t.auth.tryMcpCallback(another.internalState, did('b'))).searchParams.get('code'));
    const later = await signIn(t, fake, earlier.client, USER, 'new-consent');
    assert.equal(later.res.status, 200);
  } finally {
    await t.cleanup();
  }
});

// Holds the next store.saveNow() until released; later calls pass through.
function gateNextSave(store) {
  const real = store.saveNow.bind(store);
  let release;
  const gate = new Promise((r) => { release = r; });
  let entered;
  const reached = new Promise((r) => { entered = r; });
  let first = true;
  store.saveNow = async (...options) => {
    if (first) {
      first = false;
      entered();
      await gate;
    }
    return real(...options);
  };
  return { reached, release };
}

test('a duplicate refresh during rotation does not revoke the grant being saved', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const first = await (await signIn(t, fake, client, USER, 'one')).res.json();
    const held = gateNextSave(t.store);
    const pending = refreshWith(t, client, first.refresh_token);
    try {
      await held.reached;
      const duplicate = await refreshWith(t, client, first.refresh_token);
      assert.equal(duplicate.status, 400);
      assert.deepEqual(await duplicate.json(), { error: 'invalid_grant' });
    } finally {
      held.release();
    }
    const rotated = await pending;
    assert.equal(rotated.status, 200);
    const { access_token, refresh_token } = await rotated.json();
    assert.ok(t.auth.verifyMcpToken(access_token));
    assert.equal((await refreshWith(t, client, refresh_token)).status, 200);
  } finally {
    await t.cleanup();
  }
});

test('a refresh in flight during a sign-out yields no usable token', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    const first = await (await signIn(t, fake, client, USER, 'one')).res.json();
    const held = gateNextSave(t.store);
    const pending = refreshWith(t, client, first.refresh_token);
    await held.reached; // the new refresh token is set and waiting to be saved
    await t.auth.signOut(USER);
    held.release();
    const res = await pending;
    const body = await res.json();
    assert.equal(res.status, 400);
    assert.equal(body.error, 'invalid_grant');
    assert.equal(body.access_token, undefined);
    assert.equal(body.refresh_token, undefined);
    assert.equal((await refreshWith(t, client, first.refresh_token)).status, 400);
    assert.equal(t.auth.verifyMcpToken(first.access_token), null);
    assert.equal(t.auth.verifyMcpToken(forgedToken(client)), null);
  } finally {
    await t.cleanup();
  }
});

test('a code exchange in flight during a sign-out yields no usable token and does not rebind the client', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { body: client } = await register(t.url);
    await signIn(t, fake, client, USER, 'one');
    const flow = await startMcpFlow(t, fake, { client, state: 'two' });
    const code = new URL(await t.auth.tryMcpCallback(flow.internalState, USER)).searchParams.get('code');
    const held = gateNextSave(t.store);
    const pending = exchange(t.url, client, flow.verifier, code);
    await held.reached;
    await t.auth.signOut(USER);
    held.release();
    const res = await pending;
    assert.equal(res.status, 400);
    assert.equal((await res.json()).refresh_token, undefined);
    // The client is unbound: another account may now sign in on it.
    assert.equal((await signIn(t, fake, client, did('b'), 'three')).res.status, 200);
  } finally {
    await t.cleanup();
  }
});

test('a client unbound by sign-out is evicted 24 hours after the sign-out, not at once', async () => {
  const fake = fakeAtprotoClient();
  const clock = { t: Date.parse('2026-12-01T00:00:00Z') };
  const t = await setup({ atprotoClient: fake, now: () => clock.t });
  try {
    const { body: client } = await register(t.url);
    await signIn(t, fake, client, USER, 'one');
    clock.t += 30 * DAY;
    await t.auth.signOut(USER);
    const probe = () => fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    })).then((r) => r.status);
    await register(t.url);
    assert.equal(await probe(), 200, 'registered a month ago, but only just unbound');
    clock.t += 23 * 60 * MINUTE;
    await register(t.url);
    assert.equal(await probe(), 200, 'not yet 24 hours after the sign-out');
    clock.t += 2 * 60 * MINUTE;
    await register(t.url);
    assert.equal(await probe(), 404, 'unbound for over 24 hours');
  } finally {
    await t.cleanup();
  }
});

// Enough of the read side for createApp to mount the MCP and confirm routes.
const readSide = {
  identity: { resolveActor: async () => USER, readProfile: async () => null },
  profileIndex: { search: () => ({ profiles: [] }), get: () => null },
};

test('a valid bearer token can call a public read-only tool', async () => {
  const fake = fakeAtprotoClient();
  const profile = {
    did: USER, handle: 'fictional.example.test', cid: 'fixture-cid',
    record: { $type: 'org.itfti.profile', summary: 'Fictional repair work.' },
  };
  const t = await setup({
    atprotoClient: fake,
    appDeps: {
      ...readSide, publicBaseUrl: BASE,
      identity: { ...readSide.identity, readProfile: async () => profile },
    },
  });
  try {
    const { body: client } = await register(t.url);
    const { access_token: token } = await (await signIn(t, fake, client, USER, 'public-tool')).res.json();
    assert.ok(t.auth.verifyMcpToken(token));
    const response = await fetch(`${t.url}/mcp`, {
      method: 'POST',
      headers: { ...MCP_HEADERS, 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'profile_get', arguments: { actor: profile.handle } },
      }),
    });
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.notEqual(result.isError, true);
    assert.deepEqual(JSON.parse(result.content[0].text), profile);
  } finally {
    await t.cleanup();
  }
});

test('an oversized body gets a short plain message with no stack, whatever NODE_ENV says', async () => {
  const previous = process.env.NODE_ENV;
  process.env.NODE_ENV = 'development'; // Express prints stack traces by default in development
  const t = await setup({ appDeps: { ...readSide, publicBaseUrl: BASE } });
  try {
    const res = await fetch(`${t.url}/confirm/${'a'.repeat(32)}`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE },
      body: `decision=${'x'.repeat(5000)}`,
    });
    assert.equal(res.status, 413);
    assert.match(res.headers.get('content-type'), /text\/plain/);
    const text = await res.text();
    assert.equal(text, 'The request was too large.');
    assert.doesNotMatch(text, /node_modules|\bat \w|Error:/);
  } finally {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
    await t.cleanup();
  }
});

test('OAuth parser failures use JSON errors; POST /mcp keeps its JSON-RPC errors', async () => {
  const t = await setup({ appDeps: { ...readSide, publicBaseUrl: BASE } });
  try {
    const res = await fetch(`${t.url}/mcp/register`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"redirect_uris": [' });
    assert.equal(res.status, 400);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await res.json(), { error: 'invalid_request' });

    const token = await fetch(`${t.url}/mcp/token`, {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'key='.padEnd(17_000, 'x'),
    });
    assert.equal(token.status, 413);
    assert.equal(token.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await token.json(), { error: 'invalid_request' });

    const rpc = await fetch(`${t.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS }, body: '{' });
    assert.equal(rpc.status, 400);
    assert.equal((await rpc.json()).error.code, -32600);
    const big = await fetch(`${t.url}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS }, body: JSON.stringify({ pad: 'x'.repeat(70000) }) });
    assert.equal(big.status, 413);
    assert.equal((await big.json()).error.code, -32600);
  } finally {
    await t.cleanup();
  }
});

test('a request whose body arrives after a sign-out runs nothing', async () => {
  const fake = fakeAtprotoClient();
  const ran = [];
  const tools = [{
    name: 'needs_auth', description: 'x', inputSchema: { type: 'object', properties: {} }, annotations: {}, requiresAuth: true,
    handler: async (args, ctx) => ran.push(ctx.did),
  }];
  const t = await setup({ atprotoClient: fake, appDeps: { ...readSide, publicBaseUrl: BASE, logger: stubLogger(), tools } });
  try {
    const { body: client } = await register(t.url);
    const { access_token: token } = await (await signIn(t, fake, client, USER, 'one')).res.json();
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'needs_auth', arguments: {} } });
    const headers = { 'content-type': 'application/json', ...MCP_HEADERS, authorization: `Bearer ${token}` };
    assert.equal((await fetch(`${t.url}/mcp`, { method: 'POST', headers, body })).status, 200);
    assert.deepEqual(ran, [USER], 'the tool runs while the person is signed in');

    // Resolves when the server has accepted the token, which happens before the body is read.
    const verify = t.auth.verifyMcpToken;
    const accepted = new Promise((resolve) => {
      t.auth.verifyMcpToken = (...args) => {
        const result = verify(...args);
        if (result) resolve();
        return result;
      };
    });
    const req = http.request(`${t.url}/mcp`, { method: 'POST', headers: { ...headers, 'content-length': Buffer.byteLength(body) } });
    const answered = new Promise((resolve, reject) => req.on('response', resolve).on('error', reject));
    req.write(body.slice(0, 10));
    await accepted;
    await t.auth.signOut(USER);
    req.end(body.slice(10));
    const res = await answered;
    res.resume();
    assert.equal(res.statusCode, 401);
    assert.match(res.headers['www-authenticate'], /^Bearer resource_metadata=/);
    assert.deepEqual(ran, [USER], 'the tool did not run again');
  } finally {
    await t.cleanup();
  }
});

test('a rejected token is logged once per allowed request, and not at all once the limit is reached', async () => {
  const t = await setup({ appDeps: { ...readSide, publicBaseUrl: BASE, logger: stubLogger(), rateLimits: { anonymous: 3 } } });
  try {
    const statuses = [];
    for (let i = 0; i < 8; i++) {
      const res = await fetch(`${t.url}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...MCP_HEADERS, authorization: 'Bearer junk' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      statuses.push(res.status);
    }
    assert.deepEqual(statuses, [401, 401, 401, 429, 429, 429, 429, 429]);
    assert.equal(t.logger.logs.warn.filter((l) => /token rejected/.test(l)).length, 3);
  } finally {
    await t.cleanup();
  }
});

const SOURCE_LINK = '<a href="https://github.com/zhiganov/itfti-server">Source code</a>';

test('the consent, handle and login pages link to the source code, and the consent page escapes apostrophes', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const reg = await fetch(`${t.url}/mcp/register`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: "O'Hara <b>\"app\"</b>" }),
    });
    const client = await reg.json();
    const consent = await fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge,
    }));
    const consentHtml = await consent.text();
    assert.ok(consentHtml.includes(SOURCE_LINK));
    assert.ok(consentHtml.includes('O&#39;Hara &lt;b&gt;&quot;app&quot;&lt;/b&gt;'), 'apostrophe, tags and quotes are escaped');
    assert.match(consent.headers.get('content-security-policy'), /frame-ancestors 'none'/);
    assert.match(consent.headers.get('content-security-policy'), /style-src 'self'/);
    assert.ok(!consent.headers.get('content-security-policy').includes('unsafe-inline'));
    const cookie = flowCookie(consent);
    const consentId = consentHtml.match(/name="consent_id" value="([0-9a-f]+)"/)[1];
    const handleHtml = await (await fetch(`${t.url}/mcp/consent`, form({ consent_id: consentId, decision: 'allow' }, { cookie }))).text();
    assert.ok(handleHtml.includes(SOURCE_LINK));
    const loginHtml = await (await fetch(`${t.url}/auth/login`)).text();
    assert.ok(loginHtml.includes(SOURCE_LINK));
    assert.ok(!loginHtml.includes('<style>'));
    assert.match(loginHtml, /projects, theories of change, funding entries, your parts in projects, your guild and the projects your guild supports/);
  } finally {
    await t.cleanup();
  }
});

test('the MCP handle page serves the sign-in styles, fonts and autocomplete script', async () => {
  const t = await setup({ atprotoClient: fakeAtprotoClient() });
  try {
    const { handleHtml, handleHeaders } = await openMcpHandle(t);
    const script = handleHtml.match(/<script type="module" src="([^"]+)" data-directory="([^"]+)"/);
    assert.ok(script);
    assert.equal(script[1], '/assets/itfti-sign-in/handle-autocomplete.js');
    assert.equal(script[2], 'https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead');
    const csp = handleHeaders.get('content-security-policy').split('; ');
    assert.ok(csp.includes("script-src 'self'"));
    assert.ok(csp.includes(`connect-src ${script[2]}`));
    const scriptResponse = await fetch(new URL(script[1], t.url));
    assert.equal(scriptResponse.status, 200);
    assert.match(scriptResponse.headers.get('content-type'), /^(application|text)\/javascript/);
    await scriptResponse.body.cancel();
    assert.match(handleHtml, /id="handle-suggestions"[^>]+role="listbox"[^>]+ hidden/);

    const path = handleHtml.match(/<link rel="stylesheet" href="([^"]+)">/)?.[1];
    assert.equal(path, '/assets/itfti-sign-in/sign-in.css');
    const stylesheet = new URL(path, t.url);
    const response = await fetch(stylesheet);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type'), /^text\/css/);

    const css = await response.text();
    const sources = [...css.matchAll(/src: url\("([^"]+\.woff2)"\)/g)];
    assert.equal(sources.length, 3);
    for (const [, source] of sources) {
      const url = new URL(source, stylesheet);
      assert.equal(url.origin, stylesheet.origin);
      const font = await fetch(url);
      assert.equal(font.status, 200);
      assert.equal(Buffer.from(await font.arrayBuffer()).toString('ascii', 0, 4), 'wOF2');
    }
  } finally {
    await t.cleanup();
  }
});

test('browser login shares the MCP handle form, autocomplete and redirect-compatible CSP', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { handleHtml, handleHeaders } = await openMcpHandle(t);
    const returnPath = '/confirm/pending?note="><script>alert(1)</script>&x=1';
    const page = await fetch(`${t.url}/auth/login?${new URLSearchParams({ return: returnPath })}`);
    assert.equal(page.status, 200);
    const html = await page.text();
    const csp = page.headers.get('content-security-policy');
    assert.equal(csp, handleHeaders.get('content-security-policy'));
    assert.doesNotMatch(csp, /form-action|unsafe-inline/);
    assert.match(csp, /script-src 'self'/);
    assert.match(csp, /connect-src https:\/\/public\.api\.bsky\.app\/xrpc\/app\.bsky\.actor\.searchActorsTypeahead;/);
    assert.match(csp, /img-src https:\/\/cdn\.bsky\.app;/);
    assert.equal(page.headers.get('cache-control'), 'no-store');
    assert.equal(page.headers.get('x-frame-options'), 'DENY');
    assert.equal(page.headers.get('referrer-policy'), 'same-origin');
    assert.match(html, /<main>\s*<h1>Sign in to ItFtI<\/h1>/);
    assert.match(html, /Enter your Bluesky handle to continue/);
    assert.match(html, /projects, theories of change, funding entries, your parts in projects, your guild and the projects your guild supports/);
    assert.match(html, /<form method="GET" action="\/auth\/login">/);
    assert.ok(html.includes(`name="return" value="${escapeHtml(returnPath)}"`));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.doesNotMatch(html, /name="flow_id"|connected app|value="deny"/);
    const input = (value) => value.match(/<input type="text" id="bluesky-handle"[^>]*>/)?.[0].replace(' autofocus', '');
    assert.ok(input(html));
    assert.equal(input(html), input(handleHtml));
    assert.match(html, /Such as name\.bsky\.social\./);
    assert.match(html, /Type your name to find it/);
    assert.match(html, /id="handle-suggestions"[^>]+role="listbox"[^>]+ hidden/);
    assert.match(html, /id="handle-search-status" class="hint" aria-live="polite"/);
    const script = (value) => value.match(/<script type="module" src="[^"]+" data-directory="[^"]+" id="handle-autocomplete"><\/script>/)?.[0];
    assert.ok(script(html));
    assert.equal(script(html), script(handleHtml));
    const asset = await fetch(`${t.url}/assets/itfti-sign-in/handle-autocomplete.js`);
    assert.equal(asset.status, 200);
    assert.match(await asset.text(), /form\.requestSubmit\(\)/);
    assert.equal(fake.calls.authorize.length, 0);
    const defaultPage = await fetch(`${t.url}/auth/login`);
    assert.match(await defaultPage.text(), /name="return" value="\/"/);
  } finally {
    await t.cleanup();
  }
});

test('a leading @ and surrounding spaces are stripped from the handle at /auth/login and /mcp/handle', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    for (const typed of ['@alice.example.test', '  @alice.example.test ', ' alice.example.test\t']) {
      const login = await fetch(`${t.url}/auth/login?${new URLSearchParams({ handle: typed })}`, { redirect: 'manual' });
      assert.equal(login.status, 302);
      assert.equal(fake.calls.authorize.at(-1).handle, 'alice.example.test', JSON.stringify(typed));
    }
    // Nothing left after stripping: the form again, not a sign-in attempt.
    const before = fake.calls.authorize.length;
    const blank = await fetch(`${t.url}/auth/login?${new URLSearchParams({ handle: ' @ ' })}`, { redirect: 'manual' });
    assert.equal(blank.status, 200);
    assert.equal(fake.calls.authorize.length, before + 0);

    const { body: client } = await register(t.url);
    const params = { response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's', code_challenge: pkce().challenge };
    for (const typed of ['@alice.example.test', '  @alice.example.test ']) {
      const page = await fetch(authorizeUrl(t.url, params));
      const cookie = flowCookie(page);
      const consentId = (await page.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
      const allowed = await fetch(`${t.url}/mcp/consent`, form({ consent_id: consentId, decision: 'allow' }, { cookie }));
      const flowId = (await allowed.text()).match(/name="flow_id" value="([0-9a-f]+)"/)[1];
      const res = await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, handle: typed }, { cookie }));
      assert.equal(res.status, 302);
      assert.equal(fake.calls.authorize.at(-1).handle, 'alice.example.test', JSON.stringify(typed));
    }
    const page = await fetch(authorizeUrl(t.url, params));
    const cookie = flowCookie(page);
    const consentId = (await page.text()).match(/name="consent_id" value="([0-9a-f]+)"/)[1];
    const flowId = (await (await fetch(`${t.url}/mcp/consent`, form({ consent_id: consentId, decision: 'allow' }, { cookie }))).text()).match(/name="flow_id" value="([0-9a-f]+)"/)[1];
    assert.equal((await fetch(`${t.url}/mcp/handle`, form({ flow_id: flowId, handle: '  @ ' }, { cookie }))).status, 400);
  } finally {
    await t.cleanup();
  }
});

test('the MCP asks for every ItFtI collection, funding and guilds included, and leaves out what it has no tools for', async () => {
  const { SCOPE: APP_SCOPE } = await import('../src/rules/config.js');
  assert.match(SCOPE, /repo:org\.itfti\.funding/);
  assert.equal(SCOPE, 'atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution repo:org.itfti.group repo:org.itfti.supports');
  // Every ItFtI collection the app writes, guilds included since the guild tools (#84).
  for (const scope of APP_SCOPE.split(' ').filter((s) => s.startsWith('repo:org.itfti.'))) assert.ok(SCOPE.split(' ').includes(scope), scope);
  // Not groups' shared work or Certified: the MCP has no tools for those.
  for (const scope of APP_SCOPE.split(' ').filter((s) => s.startsWith('space:') || s.startsWith('repo:app.certified.'))) assert.ok(!SCOPE.split(' ').includes(scope), scope);
});

test('the consent page has its own title, and clientName gives a registered app its name', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const client = (await register(t.url)).body;
    const page = await fetch(authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 's',
      code_challenge: pkce().challenge, code_challenge_method: 'S256',
    }));
    assert.match(await page.text(), /<title>Connect an app to ItFtI<\/title>/);
    assert.equal(t.auth.clientName(client.client_id), 'Test client');
    assert.equal(t.auth.clientName('not-a-client'), '');
    assert.equal(t.auth.clientName(undefined), '');
  } finally {
    await t.cleanup();
  }
});

test('sign in at connect: every MCP request needs a token, discovery and the index stay public (#85)', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake, appDeps: { ...readSide, publicBaseUrl: BASE, logger: stubLogger() } });
  const challenge = `Bearer resource_metadata="${BASE}/.well-known/oauth-protected-resource", ` +
    'scope="atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution repo:org.itfti.group repo:org.itfti.supports"';
  const rpc = (body, headers = {}) => fetch(`${t.url}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', accept: MCP_HEADERS.accept, ...headers }, body: JSON.stringify(body),
  });
  try {
    // A client connecting with no token is told to sign in, from the first message on.
    const initialize = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fictional', version: '1' } } };
    for (const [body, headers] of [
      [initialize, {}],
      [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }, MCP_HEADERS],
      [{ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'profile_get', arguments: { actor: USER } } }, MCP_HEADERS],
      [{ jsonrpc: '2.0', method: 'notifications/initialized' }, MCP_HEADERS],
    ]) {
      const res = await rpc(body, headers);
      assert.equal(res.status, 401, body.method);
      assert.equal(res.headers.get('www-authenticate'), challenge, body.method);
      assert.deepEqual(await res.json(), { jsonrpc: '2.0', id: body.id ?? null, error: { code: -32001, message: 'Authentication required' } });
    }
    for (const method of ['GET', 'DELETE']) {
      const res = await fetch(`${t.url}/mcp`, { method, headers: MCP_HEADERS });
      assert.equal(res.status, 401, method);
      assert.equal(res.headers.get('www-authenticate'), challenge, method);
    }

    // The challenge leads to metadata a client can follow without a token.
    const resource = await fetch(`${t.url}/.well-known/oauth-protected-resource`);
    assert.equal(resource.status, 200);
    assert.equal((await resource.json()).resource, `${BASE}/mcp`);
    const server = await fetch(`${t.url}/.well-known/oauth-authorization-server`);
    assert.equal(server.status, 200);
    const { scopes_supported: scopes } = await server.json();
    for (const scope of ['atproto', 'repo:org.itfti.contribution']) assert.ok(scopes.includes(scope), scope);
    for (const route of ['/health', '/api/profiles', '/client-metadata.json', '/jwks.json']) {
      assert.equal((await fetch(`${t.url}${route}`)).status, 200, route);
    }
    const authorize = await fetch(`${t.url}/mcp/authorize`, { redirect: 'manual' });
    assert.notEqual(authorize.status, 401);
    const token = await fetch(`${t.url}/mcp/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=authorization_code' });
    assert.equal(token.status, 400);
    const { res: registered, body: client } = await register(t.url);
    assert.equal(registered.status, 201);

    // A CORS preflight carries no credentials, so it is never refused for lacking one.
    for (const route of ['/mcp', '/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server', '/mcp/token', '/mcp/register', '/api/profiles']) {
      const res = await fetch(`${t.url}${route}`, {
        method: 'OPTIONS', headers: { origin: BASE, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization, content-type' },
      });
      assert.equal(res.status, 200, route);
      assert.equal(res.headers.get('www-authenticate'), null, route);
    }

    // Signed in, the same requests work. A token from before a sign-out is refused as invalid.
    const { access_token: accessToken } = await (await signIn(t, fake, client, USER, 'connect')).res.json();
    const signedIn = { ...MCP_HEADERS, authorization: `Bearer ${accessToken}` };
    const hello = await rpc(initialize, { authorization: `Bearer ${accessToken}` });
    assert.equal(hello.status, 200);
    assert.equal((await hello.json()).result.protocolVersion, '2025-11-25');
    assert.equal((await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, signedIn)).status, 200);
    await t.auth.signOut(USER);
    for (const authorization of [`Bearer ${accessToken}`, 'Bearer not-a-token']) {
      const res = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' }, { ...MCP_HEADERS, authorization });
      assert.equal(res.status, 401);
      assert.equal(res.headers.get('www-authenticate'), `${challenge}, error="invalid_token"`);
      assert.equal((await res.json()).error.message, 'Invalid or expired access token');
    }
  } finally {
    await t.cleanup();
  }
});
