// Ported from Citizen-Infra/avails server/src/mcp/oauth.js (AGPL-3.0), with the
// token-extraction half of server/src/mcp/handler.js (extractAuthContext).
// Dropped: the handle-resolution fetch, the service credential and the issuer grace list.
import { Router } from 'express';
import express from 'express';
import crypto from 'node:crypto';
import { SCOPE } from '../rules/config.js';
import { createClientRegistry } from './clients.js';
import { signToken, verifyToken } from './jwt.js';

const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const MAX_REDIRECT_URIS = 10;

const isString = (v) => typeof v === 'string' && v.length > 0;

function validRedirectUri(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    return !new URL(value).hash;
  } catch {
    return false;
  }
}

function sweep(map, ttl) {
  const cutoff = Date.now() - ttl;
  for (const [key, val] of map) if (!val?.createdAt || val.createdAt < cutoff) map.delete(key);
}

const escapeHtml = (s) =>
  s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildHandleForm(params) {
  const hidden = Object.entries(params)
    .map(([k, v]) => `  <input type="hidden" name="${k}" value="${escapeHtml(v)}">`)
    .join('\n');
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
<form method="GET" action="/mcp/authorize">
${hidden}
  <input type="text" name="handle" placeholder="yourname.bsky.social" required autofocus>
  <button type="submit">Sign in with Bluesky</button>
</form>
</body>
</html>`;
}

export function createMcpOauth({ store, publicBaseUrl, jwtSecret, logger = console, getAtprotoClient }) {
  const clients = createClientRegistry({ map: new Map(), store });
  // state -> { mcpClientId, redirectUri, codeChallenge, clientState, createdAt }
  const pendingAuths = new Map();
  store.register('mcp-pending-auths', pendingAuths, { encrypted: true });
  // code -> { mcpClientId, did, codeChallenge, redirectUri, createdAt }
  const authCodes = new Map();
  store.register('mcp-auth-codes', authCodes, { encrypted: true });
  const refreshing = new Set();

  const refreshHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

  function mintAccessToken({ did, clientId }) {
    return signToken(jwtSecret, {
      sub: did, iss: publicBaseUrl, aud: publicBaseUrl, client_id: clientId, mcp_client_id: clientId,
    }, ACCESS_TTL_S);
  }

  async function issueTokens(client, { did }) {
    const refreshToken = crypto.randomBytes(32).toString('base64url');
    const previousHash = client.refreshTokenHash;
    const previousExpiry = client.refreshTokenExpiresAt;
    client.refreshTokenHash = refreshHash(refreshToken);
    client.refreshTokenExpiresAt = Date.now() + REFRESH_LIFETIME_MS;
    clients.markDirty();
    try {
      // Never send a refresh token unless its verifier survives a restart.
      await store.saveNow();
    } catch (error) {
      client.refreshTokenHash = previousHash;
      client.refreshTokenExpiresAt = previousExpiry;
      clients.markDirty();
      throw error;
    }
    return {
      access_token: mintAccessToken({ did, clientId: client.client_id }),
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_S,
      refresh_token: refreshToken,
    };
  }

  // Returns { did, clientId } for a token this service minted for itself and
  // whose client registration and DID binding still exist, else null. Both
  // lookups used to fail silently in Avails; say which one it was.
  function verifyMcpToken(token) {
    if (!isString(token)) return null;
    try {
      const claims = verifyToken(jwtSecret, token, { issuer: publicBaseUrl, audience: publicBaseUrl });
      const clientId = claims.mcp_client_id || claims.client_id;
      const client = clients.get(clientId);
      if (!client) {
        logger.warn(`MCP auth: no client registered for ${clientId} (token is valid): registration lost?`);
        return null;
      }
      if (!client.did || client.did !== claims.sub) {
        logger.warn(
          `MCP auth: client ${clientId} is bound to ${client.did === null ? 'no DID' : client.did}` +
            `, token claims ${claims.sub}: DID binding lost or mismatched`,
        );
        return null;
      }
      return { did: claims.sub, clientId };
    } catch (err) {
      logger.warn(`MCP auth: token rejected: ${err.message}`);
      return null;
    }
  }

  // If `state` belongs to an MCP flow, binds the DID, issues a one-time code and
  // returns the redirect URL for the MCP client. Otherwise returns null.
  async function tryMcpCallback(state, did) {
    if (!isString(state)) return null;
    const pending = pendingAuths.get(state);
    if (!pending) return null;
    pendingAuths.delete(state);
    store.markDirty('mcp-pending-auths');

    const redirectUrl = new URL(pending.redirectUri);
    redirectUrl.searchParams.set('state', pending.clientState);
    if (pending.createdAt < Date.now() - PENDING_TTL_MS) {
      redirectUrl.searchParams.set('error', 'access_denied');
      return redirectUrl.toString();
    }
    if (!clients.get(pending.mcpClientId)) {
      logger.warn(`MCP callback: client ${pending.mcpClientId} is no longer registered`);
      redirectUrl.searchParams.set('error', 'access_denied');
      return redirectUrl.toString();
    }
    clients.bindDid(pending.mcpClientId, did);
    // A bind lost to a restart before the next flush would leave every later
    // request from this client unauthenticated with nothing in the logs.
    await store.saveNow();

    const code = crypto.randomBytes(32).toString('hex');
    sweep(authCodes, CODE_TTL_MS);
    authCodes.set(code, {
      mcpClientId: pending.mcpClientId,
      did,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      createdAt: Date.now(),
    });
    store.markDirty('mcp-auth-codes');
    redirectUrl.searchParams.set('code', code);
    return redirectUrl.toString();
  }

  const router = Router();

  router.get('/.well-known/oauth-protected-resource', (req, res) => {
    res.json({
      resource: `${publicBaseUrl}/mcp`,
      authorization_servers: [publicBaseUrl],
      bearer_methods_supported: ['header'],
    });
  });

  router.get('/.well-known/oauth-authorization-server', (req, res) => {
    res.json({
      issuer: publicBaseUrl,
      authorization_endpoint: `${publicBaseUrl}/mcp/authorize`,
      token_endpoint: `${publicBaseUrl}/mcp/token`,
      registration_endpoint: `${publicBaseUrl}/mcp/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'],
      scopes_supported: SCOPE.split(' '),
    });
  });

  router.post('/mcp/register', express.json({ limit: '16kb' }), (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const { redirect_uris, client_name } = body;
    if (
      !Array.isArray(redirect_uris) || redirect_uris.length === 0 || redirect_uris.length > MAX_REDIRECT_URIS ||
      !redirect_uris.every(validRedirectUri)
    ) {
      return res.status(400).json({ error: 'invalid_redirect_uri' });
    }
    let client;
    try {
      client = clients.register({
        redirect_uris,
        client_name: typeof client_name === 'string' ? client_name.slice(0, 100) : 'Unknown Client',
      });
    } catch {
      return res.status(503).json({ error: 'temporarily_unavailable' });
    }
    logger.info(`MCP client registered: ${client.client_id}`);
    res.status(201).json({
      client_id: client.client_id,
      redirect_uris: client.redirect_uris,
      client_name: client.client_name,
      grant_types: client.grant_types,
      response_types: client.response_types,
      token_endpoint_auth_method: client.token_endpoint_auth_method,
    });
  });

  router.get('/mcp/authorize', async (req, res) => {
    try {
      const { response_type, client_id, redirect_uri, state, code_challenge, code_challenge_method, scope, resource, handle } = req.query;
      if (![response_type, client_id, redirect_uri, state, code_challenge].every(isString)) {
        return res.status(400).json({ error: 'Missing required OAuth parameters (response_type, client_id, redirect_uri, state, code_challenge)' });
      }
      if (response_type !== 'code') {
        return res.status(400).json({ error: 'Only response_type=code is supported' });
      }
      if (code_challenge_method !== undefined && code_challenge_method !== 'S256') {
        return res.status(400).json({ error: 'Only code_challenge_method=S256 is supported' });
      }
      const mcpClient = clients.get(client_id);
      if (!mcpClient) {
        return res.status(404).json({ error: 'Client not found. Register first via POST /mcp/register.' });
      }
      if (!mcpClient.redirect_uris.includes(redirect_uri)) {
        return res.status(400).json({ error: 'redirect_uri does not match registered URIs' });
      }

      if (!isString(handle)) {
        return res.type('html').send(buildHandleForm({
          response_type, client_id, redirect_uri, state, code_challenge,
          code_challenge_method: 'S256',
          scope: typeof scope === 'string' ? scope : '',
          resource: typeof resource === 'string' ? resource : '',
        }));
      }

      const oauthClient = await getAtprotoClient();
      const internalState = crypto.randomBytes(16).toString('hex');
      sweep(pendingAuths, PENDING_TTL_MS);
      pendingAuths.set(internalState, {
        mcpClientId: client_id,
        redirectUri: redirect_uri,
        codeChallenge: code_challenge,
        clientState: state,
        createdAt: Date.now(),
      });
      store.markDirty('mcp-pending-auths');
      let authUrl;
      try {
        authUrl = await oauthClient.authorize(handle, { state: internalState, scope: SCOPE });
      } catch (err) {
        pendingAuths.delete(internalState);
        logger.warn(`MCP authorize: sign-in could not start (${err.name || 'error'})`);
        return res.status(400).json({ error: 'sign_in_failed' });
      }
      res.redirect(authUrl.toString());
    } catch (err) {
      logger.error(`MCP authorize error: ${err.name || 'error'}`);
      res.status(500).json({ error: 'server_error' });
    }
  });

  router.post('/mcp/token', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    try {
      const { grant_type, code, client_id, redirect_uri, code_verifier, refresh_token } = req.body || {};

      if (grant_type === 'refresh_token') {
        const client = clients.get(client_id);
        if (!client || !client.did || !isString(refresh_token) || !client.refreshTokenHash ||
          !Number.isFinite(client.refreshTokenExpiresAt) || client.refreshTokenExpiresAt <= Date.now() ||
          refreshing.has(client_id)) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        const presented = Buffer.from(refreshHash(refresh_token), 'hex');
        const stored = Buffer.from(client.refreshTokenHash, 'hex');
        if (presented.length !== stored.length || !crypto.timingSafeEqual(presented, stored)) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        refreshing.add(client_id);
        try {
          return res.json(await issueTokens(client, { did: client.did }));
        } finally {
          refreshing.delete(client_id);
        }
      }

      if (grant_type !== 'authorization_code') {
        return res.status(400).json({ error: 'unsupported_grant_type', error_description: 'Only authorization_code is supported' });
      }
      if (![code, client_id, code_verifier].every(isString)) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'code, client_id, and code_verifier required' });
      }

      const authCode = authCodes.get(code);
      if (!authCode || authCode.createdAt < Date.now() - CODE_TTL_MS) {
        authCodes.delete(code);
        store.markDirty('mcp-auth-codes');
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' });
      }
      authCodes.delete(code); // one-time, whatever happens next
      store.markDirty('mcp-auth-codes');

      if (authCode.mcpClientId !== client_id) {
        return res.status(403).json({ error: 'invalid_client', error_description: 'Client ID mismatch' });
      }
      if (redirect_uri && authCode.redirectUri !== redirect_uri) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }
      const expected = crypto.createHash('sha256').update(code_verifier).digest('base64url');
      if (expected !== authCode.codeChallenge) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      const client = clients.get(client_id);
      if (!client || client.did !== authCode.did) {
        return res.status(400).json({ error: 'invalid_grant' });
      }
      return res.json(await issueTokens(client, { did: authCode.did }));
    } catch (err) {
      logger.error(`MCP token error: ${err.name || 'error'}`);
      res.status(500).json({ error: 'server_error' });
    }
  });

  return { router, tryMcpCallback, verifyMcpToken };
}
