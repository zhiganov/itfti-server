// Ported from Citizen-Infra/avails server/src/routes/auth.js and server/src/lib/sessionStore.js (AGPL-3.0)
import { Router } from 'express';
import cookieParser from 'cookie-parser';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import { JoseKey } from '@atproto/jwk-jose';
import { OAuthResponseError } from '@atproto/oauth-client-node';
import rateLimit from 'express-rate-limit';
import { SERVER_SCOPE as SCOPE } from './scope.js';
import { guardFetcher } from '../atproto/safeFetch.js';
import { BudgetedOAuthClient, oauthSessionLock } from './budgetedOAuthClient.js';
import { createExternalTokens, IDENTITY_SCOPE } from './externalTokens.js';
import { chatApprovalPage, createMcpOauth, rateLimitedPage, sendHandlePage, sendPage, sendSignInRestart } from './mcpOauth.js';
import { isSameOrigin } from './sameOrigin.js';
import { cleanHandle } from '../html.js';

export { bearerFrom } from './bearerAuth.js';

export const SESSION_COOKIE = 'itfti_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 60 * 60 * 1000;
const BROWSER_STATE_PREFIX = 'b.';
const LOGIN_COOKIE = 'itfti_login';
const loginCookieName = (nonce) => `__Host-${LOGIN_COOKIE}_${nonce}`;
const loginCookieOptions = { httpOnly: true, secure: true, sameSite: 'lax', path: '/' };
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
    return returnPath && typeof n === 'string' && /^[A-Za-z0-9_-]{22}$/.test(n) ? { returnPath, nonce: n } : null;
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

function sameGrant(left, right) {
  const one = left?.tokenSet;
  const two = right?.tokenSet;
  if (!one || !two) return false;
  return one.access_token === two.access_token ||
    (one.refresh_token && one.refresh_token === two.refresh_token);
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
  const signInCallback = new AsyncLocalStorage();
  const key = atprotoClient ? null : await parseKey(privateKeyB64);
  function saveProfileSession(did, value) {
    oauthSessions.set(did, value);
    store.markDirty('atproto-sessions');
  }
  function deleteProfileSession(did) {
    if (oauthSessions.delete(did)) store.markDirty('atproto-sessions');
  }
  const profileSessionStore = {
    async set(sub, value) {
      const callback = signInCallback.getStore();
      if (callback) {
        // The SDK saves before returning the verified state. Accept a new grant
        // only after the request has also passed ItFtI's browser and flow checks.
        callback.grant = { did: sub, value };
      } else {
        const priorRevocationUnconfirmed = oauthSessions.get(sub)?.priorRevocationUnconfirmed;
        saveProfileSession(sub, { ...value, ...(priorRevocationUnconfirmed && { priorRevocationUnconfirmed }) });
      }
    },
    async get(sub) {
      return oauthSessions.get(sub);
    },
    async del(sub) {
      deleteProfileSession(sub);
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

  async function revokeProfileGrant(value) {
    if (!value || !client.revokeStoredSession) return 'unconfirmed';
    try {
      if (await client.revokeStoredSession(value)) return 'acknowledged';
      return 'unconfirmed';
    } catch (err) {
      logger.warn('Bluesky did not acknowledge a profile grant revocation.');
      return err instanceof OAuthResponseError ? 'failed' : 'unconfirmed';
    }
  }

  // Called with the per-DID session lock held. Commit the new credentials first:
  // failed validation or storage must not revoke the working grant.
  async function acceptProfileGrant(callback) {
    if (!callback.grant) return true;
    const { did, value } = callback.grant;
    const previous = oauthSessions.get(did);
    const retirePrevious = !!previous && !sameGrant(previous, value);
    const priorRevocationUnconfirmed = !!previous?.priorRevocationUnconfirmed;
    const next = { ...value, priorRevocationUnconfirmed: priorRevocationUnconfirmed || retirePrevious };
    saveProfileSession(did, next);
    if (await store.saveNow() === false) {
      if (previous) saveProfileSession(did, previous);
      else deleteProfileSession(did);
      await store.saveNow();
      return false;
    }
    callback.grant = undefined;
    if (retirePrevious && await revokeProfileGrant(previous) === 'acknowledged' && !priorRevocationUnconfirmed) {
      saveProfileSession(did, { ...next, priorRevocationUnconfirmed: false });
      await store.saveNow();
    }
    return true;
  }

  async function discardProfileGrant(callback) {
    if (!callback.grant) return;
    const { did, value } = callback.grant;
    callback.grant = undefined;
    const current = oauthSessions.get(did);
    if (sameGrant(current, value)) return;
    const outcome = await revokeProfileGrant(value);
    if (current && outcome !== 'acknowledged') {
      saveProfileSession(did, { ...current, priorRevocationUnconfirmed: true });
      await store.saveNow();
    }
  }

  // Local sign-out takes effect even if the provider cannot be reached.
  async function signOut(did) {
    return requestLock(oauthSessionLock(did), async () => {
      const session = oauthSessions.get(did);
      deleteProfileSession(did);
      let browserChanged = false;
      for (const [id, b] of browserSessions) if (b.did === did) browserChanged = browserSessions.delete(id) || browserChanged;
      if (browserChanged) store.markDirty('browser-sessions');
      let current;
      try {
        await mcp.revokeDid(did);
      } finally {
        current = await revokeProfileGrant(session);
      }
      const remoteRevocation = current === 'acknowledged' && session.priorRevocationUnconfirmed
        ? 'unconfirmed'
        : current;
      return { remoteRevoked: remoteRevocation === 'acknowledged', remoteRevocation };
    });
  }

  const rateLimitedJson = (req, res) => res.status(429).json({ error: 'rate_limited' });
  // Browser sign-in gets a page. A caller that asks for JSON still gets JSON.
  const rateLimitedBrowser = (req, res) => req.method === 'GET' && req.accepts(['html', 'json']) === 'html'
    ? sendPage(res.status(429), rateLimitedPage())
    : rateLimitedJson(req, res);
  const limit = (max, handler = rateLimitedJson) =>
    rateLimit({
      windowMs: HOUR_MS,
      limit: max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler,
    });
  const limiters = {
    register: limit(rateLimits.register ?? 30),
    flow: limit(rateLimits.flow ?? 120),
    login: limit(rateLimits.login ?? 30, rateLimitedBrowser),
  };

  const mcp = createMcpOauth({
    store, publicBaseUrl, jwtSecret, externalTokens, logger, getAtprotoClient, getIdentityClient, getBrowserSession, limiters, now,
    fetch,
  });

  // --- Browser sessions (cookie -> DID) ---

  function createBrowserSession(did, req) {
    const cutoff = now() - SESSION_MAX_AGE_MS;
    for (const [id, s] of browserSessions) if (s.createdAt < cutoff) browserSessions.delete(id);
    browserSessions.delete(readCookie(req));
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
    if (!handle) return sendHandlePage(res, { returnPath });
    try {
      const nonce = crypto.randomBytes(16).toString('base64url');
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const url = await client.authorize(handle, { signal: ac.signal, scope: SCOPE, state: encodeBrowserState(returnPath, nonce) });
      res.cookie(loginCookieName(nonce), nonce, { ...loginCookieOptions, maxAge: LOGIN_COOKIE_MAX_AGE_MS });
      res.redirect(url.toString());
    } catch (err) {
      logger.warn(`Sign-in could not start (${err.name || 'error'})`);
      return sendHandlePage(res.status(400), {
        returnPath, handle: req.query.handle,
        error: 'Couldn’t start Bluesky sign-in. Check your handle and try again.',
      });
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
    const signOutGeneration = mcp.signOutGeneration();
    const callback = {};
    let result;
    try {
      result = await signInCallback.run(callback, () => callbackClient.callback(params));
    } catch (err) {
      if (callback.grant) await requestLock(oauthSessionLock(callback.grant.did), () => discardProfileGrant(callback));
      logger.warn(`Sign-in callback failed (${err.name || 'error'})`);
      return mcpCheck
        ? mcp.retryMcpCallback(res, appState)
        : sendSignInRestart(res, 'Bluesky sign-in didn’t finish.', 400, { returnPath: decodeBrowserState(appState)?.returnPath });
    }
    try {
      const did = result.session.did || result.session.sub;
      return await requestLock(oauthSessionLock(did), async () => {
        if (mcp.signOutGeneration(did) > signOutGeneration) {
          await discardProfileGrant(callback);
          return sendSignInRestart(res);
        }

        if (mcpCheck) {
          const completion = result.state === appState ? mcp.completeMcpCallback(result.state, did) : null;
          if (!completion?.acceptGrant) await discardProfileGrant(callback);
          if (!completion) return sendSignInRestart(res);
          if (completion.acceptGrant && !await acceptProfileGrant(callback)) {
            await discardProfileGrant(callback);
            return sendSignInRestart(res, 'Couldn’t save your Bluesky sign-in.', 503);
          }
          return res.status(302).set('Location', completion.redirect).end();
        }

        const browser = decodeBrowserState(result.state);
        const cookieName = browser && loginCookieName(browser.nonce);
        const matched = cookieName && req.cookies?.[cookieName] === browser.nonce;
        // Keep callbacks started before the cookie change usable.
        const legacy = browser && req.cookies?.[LOGIN_COOKIE] === browser.nonce;
        if (!matched && !legacy) {
          await discardProfileGrant(callback);
          if (!browser) return sendSignInRestart(res);
          logger.warn('Sign-in callback refused: it was not started in this browser');
          return sendSignInRestart(res, 'This sign-in didn’t start in this browser.', 400, { returnPath: browser.returnPath });
        }
        if (matched) res.clearCookie(cookieName, loginCookieOptions);
        if (legacy) res.clearCookie(LOGIN_COOKIE, { ...loginCookieOptions, path: '/auth' });
        if (!await acceptProfileGrant(callback)) {
          await discardProfileGrant(callback);
          return sendSignInRestart(res, 'Couldn’t save your Bluesky sign-in.', 503, { returnPath: browser.returnPath });
        }
        res.cookie(SESSION_COOKIE, createBrowserSession(did, req), {
          httpOnly: true,
          secure: true,
          sameSite: 'lax',
          maxAge: SESSION_MAX_AGE_MS,
          path: '/',
        });
        res.redirect(browser.returnPath);
      });
    } catch (err) {
      logger.error(`Sign-in callback error (${err.name || 'error'})`);
      return sendSignInRestart(res, 'Couldn’t finish signing in with Bluesky.', 500);
    } finally {
      if (callback.grant) {
        await requestLock(oauthSessionLock(callback.grant.did), () => discardProfileGrant(callback));
      }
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

  // Stop chat approval from the browser, without relying on the connected app.
  router.get('/auth/chat-approval', (req, res) => {
    const browser = getBrowserSession(req);
    if (!browser) return res.redirect('/auth/login?return=/auth/chat-approval');
    return sendPage(res, chatApprovalPage({ apps: mcp.chatApprovalApps(browser.did).map(({ name }) => name) }));
  });
  router.post('/auth/chat-approval', async (req, res) => {
    if (!isSameOrigin(req, publicBaseUrl)) return res.status(403).type('text').send('This request did not come from the chat approval page. Nothing was changed.');
    const browser = getBrowserSession(req);
    if (!browser) return res.redirect('/auth/login?return=/auth/chat-approval');
    await mcp.stopChatApproval(browser.did);
    return sendPage(res, chatApprovalPage({ apps: [], stopped: true }));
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
    canPublishText: mcp.canPublishText,
    revokeProfileUpdates: mcp.revokeProfileUpdates,
    getBrowserSession,
    // The registered name of an MCP client, for confirmation pages: (clientId) -> name | ''.
    clientName: mcp.clientName,
    // Completes an MCP authorization once ATProto sign-in has finished: (state, did) -> redirect URL | null.
    tryMcpCallback: (state, did) => mcp.completeMcpCallback(state, did)?.redirect ?? null,
  };
}
