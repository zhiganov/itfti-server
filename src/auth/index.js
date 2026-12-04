// Ported from Citizen-Infra/avails server/src/routes/auth.js and server/src/lib/sessionStore.js (AGPL-3.0)
import { Router } from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import { JoseKey } from '@atproto/jwk-jose';
import rateLimit from 'express-rate-limit';
import { SCOPE } from '../rules/config.js';
import { guardFetcher } from '../atproto/safeFetch.js';
import { BudgetedOAuthClient } from './budgetedOAuthClient.js';
import { createExternalTokens, IDENTITY_SCOPE } from './externalTokens.js';
import { createMcpOauth, sendPage, sendSignInRestart } from './mcpOauth.js';
import { cleanHandle, escapeHtml, SOURCE_FOOTER } from '../html.js';

export { bearerFrom } from './bearerAuth.js';

export const SESSION_COOKIE = 'itfti_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 60 * 60 * 1000;
const BROWSER_STATE_PREFIX = 'b.';
const LOGIN_COOKIE = 'itfti_login';
const LOGIN_COOKIE_MAX_AGE_MS = 10 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const MIN_JWT_SECRET_LENGTH = 32;

// A return target must stay on this site: one path, starting with a single "/".
export function safeReturnPath(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > 2048) return null;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) return null;
  if (/[\u0000-\u001f\u007f]/.test(value)) return null;
  try {
    const url = new URL(value, 'http://site.invalid');
    if (url.origin !== 'http://site.invalid') return null;
  } catch {
    return null;
  }
  return value;
}

// The browser return path and a nonce ride in the ATProto state, which the verified
// callback hands back. The nonce must match a cookie set in the same browser, so a
// sign-in started by someone else cannot be completed here (login CSRF).
const encodeBrowserState = (returnPath, nonce) =>
  BROWSER_STATE_PREFIX + Buffer.from(JSON.stringify({ r: returnPath, n: nonce }), 'utf8').toString('base64url');

function decodeBrowserState(state) {
  if (typeof state !== 'string' || !state.startsWith(BROWSER_STATE_PREFIX)) return null;
  try {
    const { r, n } = JSON.parse(Buffer.from(state.slice(BROWSER_STATE_PREFIX.length), 'base64url').toString('utf8'));
    const returnPath = safeReturnPath(r);
    return returnPath && typeof n === 'string' && n ? { returnPath, nonce: n } : null;
  } catch {
    return null;
  }
}

// Single-process lock: prevents concurrent token refreshes for the same DID.
export function createLock() {
  const locks = new Map();
  return async (key, fn) => {
    // A waiter only waits for the holder to finish; it must not inherit its failure.
    while (locks.has(key)) await locks.get(key);
    const promise = fn();
    const tail = promise.then(() => {}, () => {}).then(() => {
      if (locks.get(key) === tail) locks.delete(key);
    });
    locks.set(key, tail);
    return promise;
  };
}

function parseKey(privateKeyB64) {
  // Base64 avoids env-var escaping trouble with JSON; raw JSON is accepted for local dev.
  let json;
  try {
    json = Buffer.from(privateKeyB64, 'base64').toString('utf8');
    JSON.parse(json);
  } catch {
    json = privateKeyB64;
  }
  return JoseKey.fromImportable(json);
}

function loginForm(returnPath) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in to ItFtI</title>
<style>body{font-family:system-ui;max-width:400px;margin:100px auto;padding:20px}
input{width:100%;padding:8px;margin:8px 0;box-sizing:border-box;border:1px solid #d6d3d1;border-radius:4px}
button{background:#1c1917;color:white;border:none;padding:10px 20px;border-radius:4px;cursor:pointer;width:100%}</style>
</head>
<body>
<h2>Sign in to ItFtI</h2>
<p>Enter your Bluesky handle to continue</p>
<form method="GET" action="/auth/login">
  <input type="hidden" name="return" value="${escapeHtml(returnPath)}">
  <input type="text" name="handle" placeholder="yourname.bsky.social" required autofocus>
  <button type="submit">Sign in with Bluesky</button>
</form>
${SOURCE_FOOTER}
</body>
</html>`;
}

/**
 * Builds the sign-in chain. Nothing here touches the network until a request
 * needs it: the ATProto client is built lazily and sessions are restored only
 * on request paths (avails#117).
 *
 * Async because the signing key is imported up front (local only, no network): an
 * invalid key rejects here, at startup, instead of failing requests later.
 *
 * Every outbound fetch the OAuth client makes, including authenticated PDS record
 * fetches, goes through the same destination guard as identity reads: public https
 * hosts only, no IP-number hosts, no redirects. The SDK does not itself reject 3xx
 * on PAR, token or resource requests; the guard's redirect refusal does, which is
 * intended, and no step of the sign-in relies on following one.
 *
 * `atprotoClient` replaces the real OAuth client; `lookup` replaces DNS; `rateLimits`
 * overrides per-IP request limits per hour; `now` is the clock for expiries. All are test seams.
 */
export async function createAuth({
  store, publicBaseUrl, privateKeyB64, jwtSecret, externalMcp = {}, logger = console,
  fetch = globalThis.fetch, lookup, atprotoClient, rateLimits = {}, now = Date.now,
} = {}) {
  if (!store) throw new Error('createAuth needs a store');
  if (!publicBaseUrl || new URL(publicBaseUrl).origin !== publicBaseUrl) {
    throw new Error('publicBaseUrl must be an origin such as https://mcp.example.org');
  }
  if (!atprotoClient && !privateKeyB64) throw new Error('ATPROTO_PRIVATE_KEY is required');
  if (typeof jwtSecret !== 'string' || jwtSecret.length < MIN_JWT_SECRET_LENGTH) {
    throw new Error(`MCP_JWT_SECRET must be at least ${MIN_JWT_SECRET_LENGTH} characters`);
  }

  // ATProto OAuth client state. Both maps are encrypted at rest.
  const oauthStates = new Map(); // state -> { at, value }
  const oauthSessions = new Map(); // DID -> session data managed by the OAuth client
  const browserSessions = new Map(); // session id -> { did, createdAt }
  store.register('atproto-states', oauthStates, { encrypted: true });
  store.register('atproto-sessions', oauthSessions, { encrypted: true });
  store.register('browser-sessions', browserSessions, { encrypted: true });

  const requestLock = createLock();
  const key = atprotoClient ? null : await parseKey(privateKeyB64);
  const profileSessionStore = {
    async set(sub, value) {
      oauthSessions.set(sub, value);
      store.markDirty('atproto-sessions');
    },
    async get(sub) {
      return oauthSessions.get(sub);
    },
    async del(sub) {
      oauthSessions.delete(sub);
      store.markDirty('atproto-sessions');
    },
  };
  // The SDK checks the returned DID against the upstream issuer. This flow needs
  // only that verified DID, and never retains credentials for an upstream session.
  const identitySessionStore = {
    async set(sub, { tokenSet }) {
      if (tokenSet.scope !== IDENTITY_SCOPE) throw new Error('Unexpected scope on identity-only sign-in');
    },
    async get() {},
    async del() {},
  };

  const buildAtprotoClient = (identityOnly) => new BudgetedOAuthClient({
    fetch: guardFetcher(fetch, lookup),
    clientMetadata: {
      client_id: `${publicBaseUrl}/${identityOnly ? 'identity-client-metadata.json' : 'client-metadata.json'}`,
      client_name: identityOnly ? 'ItFtI identity sign-in' : 'ItFtI impact profiles',
      client_uri: publicBaseUrl,
      redirect_uris: [`${publicBaseUrl}/auth/callback`],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      application_type: 'web',
      token_endpoint_auth_method: 'private_key_jwt',
      token_endpoint_auth_signing_alg: 'ES256',
      dpop_bound_access_tokens: true,
      scope: identityOnly ? IDENTITY_SCOPE : SCOPE,
      jwks_uri: `${publicBaseUrl}/jwks.json`,
    },
    keyset: [key],
    requestLock,
    stateStore: {
      async set(k, value) {
        const cutoff = now() - OAUTH_STATE_TTL_MS;
        for (const [existing, entry] of oauthStates) if (entry.at < cutoff) oauthStates.delete(existing);
        oauthStates.set(k, { at: now(), value, identityOnly });
        store.markDirty('atproto-states');
      },
      async get(k) {
        const entry = oauthStates.get(k);
        // Older states belong to the profile client.
        return entry && !!entry.identityOnly === identityOnly && entry.at >= now() - OAUTH_STATE_TTL_MS
          ? entry.value
          : undefined;
      },
      async del(k) {
        oauthStates.delete(k);
        store.markDirty('atproto-states');
      },
    },
    sessionStore: identityOnly ? identitySessionStore : profileSessionStore,
  });

  const client = atprotoClient || buildAtprotoClient(false);
  let externalTokens;
  let identityClient;
  try {
    externalTokens = createExternalTokens(externalMcp, { issuer: publicBaseUrl, upstreamJwks: client.jwks });
    if (externalTokens) identityClient = atprotoClient || buildAtprotoClient(true);
  } catch (err) {
    externalTokens = null;
    logger.warn(`External MCP token issuance is disabled: ${err.message}`);
  }
  const getAtprotoClient = async () => client;
  const getIdentityClient = async () => identityClient;

  // Rebuilds the live OAuth session for a DID. Request paths only, never startup.
  async function restoreSession(did) {
    try {
      const client = await getAtprotoClient();
      return (await client.restore(did)) || null;
    } catch (err) {
      logger.warn(`Could not restore the ATProto session for ${did} (${err.name || 'error'})`);
      return null;
    }
  }

  // Revokes the person's ATProto session where the SDK allows it, then removes every
  // local trace: the OAuth session and each browser session for the DID.
  async function signOut(did) {
    let remoteRevoked = false;
    const session = await restoreSession(did);
    if (session && typeof session.signOut === 'function') {
      try {
        await session.signOut();
        remoteRevoked = true;
      } catch (err) {
        logger.warn(`Could not revoke the ATProto session for ${did} (${err.name || 'error'})`);
      }
    }
    if (oauthSessions.delete(did)) store.markDirty('atproto-sessions');
    let browserChanged = false;
    for (const [id, b] of browserSessions) if (b.did === did) browserChanged = browserSessions.delete(id) || browserChanged;
    if (browserChanged) store.markDirty('browser-sessions');
    await mcp.revokeDid(did);
    return { remoteRevoked };
  }

  const limit = (max) =>
    rateLimit({
      windowMs: HOUR_MS,
      limit: max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (req, res) => res.status(429).json({ error: 'rate_limited' }),
    });
  const limiters = {
    register: limit(rateLimits.register ?? 30),
    flow: limit(rateLimits.flow ?? 120),
    login: limit(rateLimits.login ?? 30),
  };

  const mcp = createMcpOauth({
    store, publicBaseUrl, jwtSecret, externalTokens, logger, getAtprotoClient, getIdentityClient, getBrowserSession, limiters, now,
  });

  // --- Browser sessions (cookie -> DID) ---

  function createBrowserSession(did) {
    const cutoff = now() - SESSION_MAX_AGE_MS;
    for (const [id, s] of browserSessions) if (s.createdAt < cutoff) browserSessions.delete(id);
    const id = crypto.randomBytes(32).toString('hex');
    browserSessions.set(id, { did, createdAt: now() });
    store.markDirty('browser-sessions');
    return id;
  }

  function readCookie(req) {
    if (req.cookies) return req.cookies[SESSION_COOKIE];
    const header = req.headers?.cookie;
    if (typeof header !== 'string') return undefined;
    for (const part of header.split(';')) {
      const i = part.indexOf('=');
      if (i > 0 && part.slice(0, i).trim() === SESSION_COOKIE) {
        try {
          return decodeURIComponent(part.slice(i + 1).trim());
        } catch {
          return undefined;
        }
      }
    }
    return undefined;
  }

  function getBrowserSession(req) {
    const id = readCookie(req);
    if (typeof id !== 'string' || !id) return null;
    const session = browserSessions.get(id);
    if (!session) return null;
    if (session.createdAt < now() - SESSION_MAX_AGE_MS) {
      browserSessions.delete(id);
      store.markDirty('browser-sessions');
      return null;
    }
    return { did: session.did };
  }

  // --- Routes ---

  const router = Router();
  router.use(cookieParser());
  router.use(mcp.router);

  router.get('/client-metadata.json', (req, res) => {
    try {
      res.json(client.clientMetadata);
    } catch {
      res.status(500).json({ error: 'server_error' });
    }
  });

  if (identityClient) {
    router.get('/identity-client-metadata.json', (req, res) => res.json(identityClient.clientMetadata));
  }

  router.get('/jwks.json', (req, res) => {
    try {
      res.json(client.jwks);
    } catch {
      res.status(500).json({ error: 'server_error' });
    }
  });

  router.get('/auth/login', limiters.login, async (req, res) => {
    const returnPath = req.query.return === undefined ? '/' : safeReturnPath(req.query.return);
    if (!returnPath) return res.status(400).json({ error: 'invalid_return' });
    const handle = cleanHandle(req.query.handle);
    if (!handle) return sendPage(res, loginForm(returnPath));
    try {
      const nonce = crypto.randomBytes(16).toString('base64url');
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const url = await client.authorize(handle, { signal: ac.signal, scope: SCOPE, state: encodeBrowserState(returnPath, nonce) });
      res.cookie(LOGIN_COOKIE, nonce, {
        httpOnly: true, secure: true, sameSite: 'lax', maxAge: LOGIN_COOKIE_MAX_AGE_MS, path: '/auth',
      });
      res.redirect(url.toString());
    } catch (err) {
      logger.warn(`Sign-in could not start (${err.name || 'error'})`);
      res.status(400).json({ error: 'sign_in_failed' });
    }
  });

  async function completeSignIn(req, res, params, appState, callbackClient) {
    if (!callbackClient) return sendSignInRestart(res);
    const mcpCheck = mcp.checkMcpCallback(req, appState);
    if (mcpCheck?.error) {
      logger.warn(`MCP sign-in callback refused: ${mcpCheck.error}`);
      return mcpCheck.error === 'sign_in_not_started_here'
        ? sendSignInRestart(res, 'This sign-in didn’t start in this browser.')
        : sendSignInRestart(res);
    }
    let result;
    try {
      result = await callbackClient.callback(params);
    } catch (err) {
      logger.warn(`Sign-in callback failed (${err.name || 'error'})`);
      return mcpCheck
        ? mcp.retryMcpCallback(res, appState)
        : sendSignInRestart(res, 'Bluesky sign-in didn’t finish.');
    }
    try {
      const did = result.session.did || result.session.sub;
      if (mcpCheck) {
        if (result.state !== appState) return sendSignInRestart(res);
        const mcpRedirect = await mcp.tryMcpCallback(result.state, did);
        if (!mcpRedirect) return sendSignInRestart(res);
        return res.status(302).set('Location', mcpRedirect).end();
      }

      const browser = decodeBrowserState(result.state);
      if (!browser) return sendSignInRestart(res);
      const cookieNonce = req.cookies?.[LOGIN_COOKIE];
      res.clearCookie(LOGIN_COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/auth' });
      if (typeof cookieNonce !== 'string' || cookieNonce !== browser.nonce) {
        logger.warn('Sign-in callback refused: it was not started in this browser');
        return sendSignInRestart(res, 'This sign-in didn’t start in this browser.');
      }
      res.cookie(SESSION_COOKIE, createBrowserSession(did), {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE_MS,
        path: '/',
      });
      res.redirect(browser.returnPath);
    } catch (err) {
      logger.error(`Sign-in callback error (${err.name || 'error'})`);
      return sendSignInRestart(res, 'Couldn’t finish signing in with Bluesky.', 500);
    }
  }

  // The SDK returns appState only after exchanging the code. Read it before the
  // exchange and finish one callback at a time so a replay cannot replace a live flow.
  router.get('/auth/callback', (req, res) => {
    const params = new URLSearchParams(req.url.split('?')[1] || '');
    const providerState = oauthStates.get(params.get('state'));
    const appState = providerState?.value?.appState;
    const callbackClient = providerState?.identityOnly ? identityClient : client;
    const complete = () => completeSignIn(req, res, params, appState, callbackClient);
    return typeof appState === 'string' ? requestLock(`sign-in-callback:${appState}`, complete) : complete();
  });

  router.post('/auth/logout', (req, res) => {
    const id = readCookie(req);
    if (typeof id === 'string' && browserSessions.delete(id)) store.markDirty('browser-sessions');
    res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    res.json({ ok: true });
  });

  return {
    router,
    getAtprotoClient,
    restoreSession,
    signOut,
    verifyMcpToken: mcp.verifyMcpToken,
    canPublishProfileUpdate: mcp.canPublishProfileUpdate,
    revokeProfileUpdates: mcp.revokeProfileUpdates,
    getBrowserSession,
    // Completes an MCP authorization once ATProto sign-in has finished: (state, did) -> redirect URL | null.
    tryMcpCallback: mcp.tryMcpCallback,
  };
}
