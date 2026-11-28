// Ported from Citizen-Infra/avails server/src/routes/auth.js and server/src/lib/sessionStore.js (AGPL-3.0)
import { Router } from 'express';
import cookieParser from 'cookie-parser';
import crypto from 'node:crypto';
import { JoseKey } from '@atproto/jwk-jose';
import { SCOPE } from '../rules/config.js';
import { BudgetedOAuthClient } from './budgetedOAuthClient.js';
import { createMcpOauth } from './mcpOauth.js';

export const SESSION_COOKIE = 'itfti_session';
const SESSION_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const OAUTH_STATE_TTL_MS = 60 * 60 * 1000;
const BROWSER_STATE_PREFIX = 'b.';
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

const encodeReturn = (path) => BROWSER_STATE_PREFIX + Buffer.from(path, 'utf8').toString('base64url');

function decodeReturn(state) {
  if (typeof state !== 'string' || !state.startsWith(BROWSER_STATE_PREFIX)) return null;
  return safeReturnPath(Buffer.from(state.slice(BROWSER_STATE_PREFIX.length), 'base64url').toString('utf8'));
}

// Single-process lock: prevents concurrent token refreshes for the same DID.
function createLock() {
  const locks = new Map();
  return async (key, fn) => {
    while (locks.has(key)) await locks.get(key);
    const promise = fn();
    locks.set(key, promise.finally(() => locks.delete(key)));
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

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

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
</body>
</html>`;
}

/**
 * Builds the sign-in chain. Nothing here touches the network until a request
 * needs it: the ATProto client is built lazily and sessions are restored only
 * on request paths (avails#117).
 *
 * `atprotoClient` is a test seam that replaces the real OAuth client.
 */
export function createAuth({ store, publicBaseUrl, privateKeyB64, jwtSecret, logger = console, fetch = globalThis.fetch, atprotoClient } = {}) {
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
  let clientPromise = null;

  function getAtprotoClient() {
    if (atprotoClient) return Promise.resolve(atprotoClient);
    clientPromise ||= (async () => {
      const key = await parseKey(privateKeyB64);
      return new BudgetedOAuthClient({
        fetch,
        clientMetadata: {
          client_id: `${publicBaseUrl}/client-metadata.json`,
          client_name: 'ItFtI impact profiles',
          client_uri: publicBaseUrl,
          redirect_uris: [`${publicBaseUrl}/auth/callback`],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          application_type: 'web',
          token_endpoint_auth_method: 'private_key_jwt',
          token_endpoint_auth_signing_alg: 'ES256',
          dpop_bound_access_tokens: true,
          scope: SCOPE,
          jwks_uri: `${publicBaseUrl}/jwks.json`,
        },
        keyset: [key],
        requestLock,
        stateStore: {
          async set(k, value) {
            const cutoff = Date.now() - OAUTH_STATE_TTL_MS;
            for (const [existing, entry] of oauthStates) if (entry.at < cutoff) oauthStates.delete(existing);
            oauthStates.set(k, { at: Date.now(), value });
            store.markDirty('atproto-states');
          },
          async get(k) {
            const entry = oauthStates.get(k);
            return entry && entry.at >= Date.now() - OAUTH_STATE_TTL_MS ? entry.value : undefined;
          },
          async del(k) {
            oauthStates.delete(k);
            store.markDirty('atproto-states');
          },
        },
        sessionStore: {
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
        },
      });
    })().catch((err) => {
      clientPromise = null;
      throw err;
    });
    return clientPromise;
  }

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

  const mcp = createMcpOauth({ store, publicBaseUrl, jwtSecret, logger, getAtprotoClient });

  // --- Browser sessions (cookie -> DID) ---

  function createBrowserSession(did) {
    const cutoff = Date.now() - SESSION_MAX_AGE_MS;
    for (const [id, s] of browserSessions) if (s.createdAt < cutoff) browserSessions.delete(id);
    const id = crypto.randomBytes(32).toString('hex');
    browserSessions.set(id, { did, createdAt: Date.now() });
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
    if (session.createdAt < Date.now() - SESSION_MAX_AGE_MS) {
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

  router.get('/client-metadata.json', async (req, res) => {
    try {
      res.json((await getAtprotoClient()).clientMetadata);
    } catch {
      res.status(500).json({ error: 'server_error' });
    }
  });

  router.get('/jwks.json', async (req, res) => {
    try {
      res.json((await getAtprotoClient()).jwks);
    } catch {
      res.status(500).json({ error: 'server_error' });
    }
  });

  router.get('/auth/login', async (req, res) => {
    const returnPath = req.query.return === undefined ? '/' : safeReturnPath(req.query.return);
    if (!returnPath) return res.status(400).json({ error: 'invalid_return' });
    const { handle } = req.query;
    if (typeof handle !== 'string' || !handle) return res.type('html').send(loginForm(returnPath));
    try {
      const client = await getAtprotoClient();
      const ac = new AbortController();
      res.on('close', () => ac.abort());
      const url = await client.authorize(handle, { signal: ac.signal, scope: SCOPE, state: encodeReturn(returnPath) });
      res.redirect(url.toString());
    } catch (err) {
      logger.warn(`Sign-in could not start (${err.name || 'error'})`);
      res.status(400).json({ error: 'sign_in_failed' });
    }
  });

  // The one ATProto callback: serves the MCP flow and the browser flow.
  router.get('/auth/callback', async (req, res) => {
    let result;
    try {
      const client = await getAtprotoClient();
      result = await client.callback(new URLSearchParams(req.url.split('?')[1] || ''));
    } catch (err) {
      logger.warn(`Sign-in callback failed (${err.name || 'error'})`);
      return res.status(400).json({ error: 'sign_in_failed' });
    }
    try {
      const did = result.session.did || result.session.sub;
      const mcpRedirect = await mcp.tryMcpCallback(result.state, did);
      if (mcpRedirect) return res.status(302).set('Location', mcpRedirect).end();

      const returnPath = decodeReturn(result.state);
      if (!returnPath) return res.status(400).json({ error: 'unknown_sign_in' });
      res.cookie(SESSION_COOKIE, createBrowserSession(did), {
        httpOnly: true,
        secure: true,
        sameSite: 'lax',
        maxAge: SESSION_MAX_AGE_MS,
        path: '/',
      });
      res.redirect(returnPath);
    } catch (err) {
      logger.error(`Sign-in callback error (${err.name || 'error'})`);
      res.status(500).json({ error: 'server_error' });
    }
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
    verifyMcpToken: mcp.verifyMcpToken,
    getBrowserSession,
    // Completes an MCP authorization once ATProto sign-in has finished: (state, did) -> redirect URL | null.
    tryMcpCallback: mcp.tryMcpCallback,
  };
}
