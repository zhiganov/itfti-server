import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createApp } from '../src/index.js';
import { createStore } from '../src/store.js';
import { createAuth, safeReturnPath, SESSION_COOKIE } from '../src/auth/index.js';
import { signToken, verifyToken } from '../src/auth/jwt.js';
import { SCOPE } from '../src/rules/config.js';
import { did, stubLogger } from './helpers.js';

const BASE = 'https://mcp.example.test';
const SECRET = 'a-throwaway-secret-that-is-long-enough-for-tests';
const REDIRECT = 'http://127.0.0.1:9999/callback';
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

async function setup(options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-auth-'));
  const logger = stubLogger();
  const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger });
  const registered = [];
  const register = store.register;
  store.register = (name, map, opts) => {
    registered.push({ name, encrypted: opts?.encrypted === true });
    return register(name, map, opts);
  };
  const auth = createAuth({
    store,
    publicBaseUrl: BASE,
    privateKeyB64: throwawayKey(),
    jwtSecret: SECRET,
    logger,
    fetch: failingFetch,
    ...options,
  });
  await store.load();
  const server = createApp({ auth }).listen(0);
  await new Promise((r) => server.once('listening', r));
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

// Registers, starts authorize with a handle, and returns the internal state the
// callback would carry. The ATProto sign-in itself is the fake client's.
async function startMcpFlow(t, fake) {
  const { body: client } = await register(t.url);
  const { verifier, challenge } = pkce();
  const res = await fetch(
    authorizeUrl(t.url, {
      response_type: 'code', client_id: client.client_id, redirect_uri: REDIRECT, state: 'client-state',
      code_challenge: challenge, code_challenge_method: 'S256', handle: 'someone.example.test',
    }),
    { redirect: 'manual' },
  );
  assert.equal(res.status, 302);
  const sent = fake.calls.authorize.at(-1);
  return { client, verifier, challenge, internalState: sent.state, sent };
}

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
      'atproto-sessions', 'atproto-states', 'browser-sessions', 'mcp-auth-codes', 'mcp-clients', 'mcp-pending-auths',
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

test('well-known documents point at this origin and the profile scope', async () => {
  const t = await setup();
  try {
    const resource = await (await fetch(`${t.url}/.well-known/oauth-protected-resource`)).json();
    assert.equal(resource.resource, `${BASE}/mcp`);
    assert.deepEqual(resource.authorization_servers, [BASE]);
    const server = await (await fetch(`${t.url}/.well-known/oauth-authorization-server`)).json();
    assert.equal(server.issuer, BASE);
    assert.equal(server.registration_endpoint, `${BASE}/mcp/register`);
    assert.deepEqual(server.scopes_supported, ['atproto', 'repo:org.itfti.profile']);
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
    for (const bad of [[], ['not a url'], [5], ['https://x.test/#frag']]) {
      const r = await fetch(`${t.url}/mcp/register`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: bad }),
      });
      assert.equal(r.status, 400, JSON.stringify(bad));
    }
  } finally {
    await t.cleanup();
  }
});

test('/mcp/authorize rejects an unknown client, a mismatched redirect_uri and a missing code_challenge', async () => {
  const t = await setup({ atprotoClient: fakeAtprotoClient() });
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
    // Valid parameters without a handle get the handle form, not a redirect.
    const form = await get(base);
    assert.equal(form.status, 200);
    assert.match(await form.text(), /Sign in to ItFtI/);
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
    const { client, internalState } = await startMcpFlow(t, fake);
    await t.auth.tryMcpCallback(internalState, USER);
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

test('browser sign-in sets a hardened cookie and getBrowserSession reads it', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const start = await fetch(`${t.url}/auth/login?return=/confirm&handle=someone.example.test`, { redirect: 'manual' });
    assert.equal(start.status, 302);
    fake.callbackResult = { session: { did: USER }, state: fake.calls.authorize.at(-1).state };
    const cb = await fetch(`${t.url}/auth/callback?code=x&state=y&iss=z`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    assert.equal(cb.headers.get('location'), '/confirm');
    const setCookie = cb.headers.get('set-cookie');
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
  const t = await setup({ atprotoClient: fake });
  try {
    await fetch(`${t.url}/auth/login?return=/confirm&handle=someone.example.test`, { redirect: 'manual' });
    fake.callbackResult = { session: { did: USER }, state: fake.calls.authorize.at(-1).state };
    const cb = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual' });
    const value = cb.headers.get('set-cookie').split(';')[0];
    const realNow = Date.now;
    Date.now = () => realNow() + 31 * 24 * 60 * 60 * 1000;
    try {
      assert.equal(t.auth.getBrowserSession({ headers: { cookie: value } }), null);
    } finally {
      Date.now = realNow;
    }
  } finally {
    await t.cleanup();
  }
});

test('the callback serves the MCP flow too, and refuses an unknown state', async () => {
  const fake = fakeAtprotoClient();
  const t = await setup({ atprotoClient: fake });
  try {
    const { internalState } = await startMcpFlow(t, fake);
    fake.callbackResult = { session: { did: USER }, state: internalState };
    const cb = await fetch(`${t.url}/auth/callback?code=x`, { redirect: 'manual' });
    assert.equal(cb.status, 302);
    assert.match(cb.headers.get('location'), /^http:\/\/127\.0\.0\.1:9999\/callback\?.*code=/);
    assert.equal(cb.headers.get('set-cookie'), null, 'an MCP sign-in does not start a browser session');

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

test('createAuth refuses a missing key, a short secret and a bad origin', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-auth-'));
  try {
    const store = createStore({ dir, key: crypto.randomBytes(32).toString('base64'), logger: stubLogger() });
    const ok = { store, publicBaseUrl: BASE, privateKeyB64: throwawayKey(), jwtSecret: SECRET };
    assert.throws(() => createAuth({ ...ok, privateKeyB64: undefined }), /ATPROTO_PRIVATE_KEY/);
    assert.throws(() => createAuth({ ...ok, jwtSecret: 'short' }), /MCP_JWT_SECRET/);
    assert.throws(() => createAuth({ ...ok, publicBaseUrl: `${BASE}/path` }), /origin/);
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
