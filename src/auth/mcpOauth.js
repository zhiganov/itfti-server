// Ported from Citizen-Infra/avails server/src/mcp/oauth.js (AGPL-3.0), with the
// token-extraction half of server/src/mcp/handler.js (extractAuthContext).
// Dropped: the handle-resolution fetch, the service credential and the issuer grace list.
// Added: a consent step before sign-in, DID binding at token exchange only.
import { Router } from 'express';
import express from 'express';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { SERVER_SCOPE as SCOPE } from './scope.js';
import { createClientRegistry } from './clients.js';
import { IDENTITY_SCOPE } from './externalTokens.js';
import { signToken, verifyToken } from './jwt.js';
import { isSameOrigin } from './sameOrigin.js';
import { cleanHandle, escapeHtml, SOURCE_FOOTER } from '../html.js';
import { handleOf } from '../accountNames.js';

const PENDING_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const ACCESS_TTL_S = 24 * 60 * 60;
const REFRESH_LIFETIME_MS = 90 * 24 * 60 * 60 * 1000;
const PROFILE_SCOPES = SCOPE.split(' ');
const MAX_REDIRECT_URIS = 5;
const MAX_REDIRECT_URI_LENGTH = 2000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', '[::1]', 'localhost']);

// Ties a whole sign-in, including the return from Bluesky, to the browser that opened the
// Allow page. The __Host- prefix stops other itfti.org sites from setting it.
const FLOW_COOKIE = '__Host-itfti_mcp_flow';

// Marks the app state of an MCP sign-in, so its return from Bluesky is still known to be
// MCP after its pending record has been cleared.
const MCP_STATE_PREFIX = 'mcp.';

const isString = (v) => typeof v === 'string' && v.length > 0;
const validChallenge = (value) => /^[A-Za-z0-9_-]{43,128}$/.test(value);

function oauthRequestError(err, req, res, next) {
  if (res.headersSent) return next(err);
  const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
  return res.status(status).json({ error: status === 500 ? 'server_error' : 'invalid_request' });
}

// https, http on a loopback host, or a private-use scheme with a dot (RFC 8252,
// e.g. com.example.app:). Never javascript:, data: or file:.
function validRedirectUri(value) {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI_LENGTH) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.hash || url.username || url.password) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:') return LOOPBACK_HOSTS.has(url.hostname);
  return /^[a-z][a-z0-9+-]*(\.[a-z0-9+-]+)+:$/.test(url.protocol);
}

function sweep(map, ttl, now) {
  const cutoff = now() - ttl;
  for (const [key, val] of map) if (!val?.createdAt || val.createdAt < cutoff) map.delete(key);
}

const SIGN_IN_ASSETS = '/assets/itfti-sign-in';
const HANDLE_DIRECTORY = 'https://public.api.bsky.app/xrpc/app.bsky.actor.searchActorsTypeahead';
// Suggestions show account photos from Bluesky's image host only.
const HANDLE_AVATARS = 'https://cdn.bsky.app';
const PROFILE_READER = 'https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile';
const PAGE_CSP = "default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const HANDLE_PAGE_CSP = `frame-ancestors 'none'; default-src 'none'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src ${HANDLE_DIRECTORY}; img-src ${HANDLE_AVATARS}; base-uri 'none'`;
const pageHead = (title = 'Sign in to ItFtI') => `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#890405">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="${SIGN_IN_ASSETS}/sign-in.css">
</head>
<body>
<main>`;
const PAGE_HEAD = pageHead();

const PAGE_END = `</main>
<footer>${SOURCE_FOOTER}</footer>
</body>
</html>`;

// Sign-in pages are never framed or cached, and send no Referer off-site.
export function sendPage(res, html, { csp = PAGE_CSP } = {}) {
  res.set({
    'Cache-Control': 'no-store',
    'Referrer-Policy': 'same-origin', // no-referrer would make browsers send Origin: null on form POSTs
    'X-Frame-Options': 'DENY',
    'Content-Security-Policy': csp,
  });
  return res.type('html').send(html);
}

// `returnPath` is set only for a browser sign-in, which can start again here. An app's
// sign-in must start again from the app.
export function sendSignInRestart(res, message = 'This sign-in has expired or already ended.', status = 400, { returnPath } = {}) {
  const again = typeof returnPath === 'string'
    ? `\n<p><a href="${escapeHtml(returnPath === '/' ? '/auth/login' : `/auth/login?return=${encodeURIComponent(returnPath)}`)}">Sign in again</a></p>` : '';
  return sendPage(res.status(status), `${pageHead('Start sign-in again')}
<h1>Start sign-in again</h1>
<p>${escapeHtml(message)}</p>
<p>Return to the app or page where you started sign-in and try again.</p>${again}
${PAGE_END}`);
}

// Too many sign-ins from one address.
export function rateLimitedPage() {
  return `${pageHead('Too many sign-ins')}
<h1>Too many sign-ins</h1>
<p>Too many sign-in attempts from this network. Wait a few minutes, then try again.</p>
${PAGE_END}`;
}

// Non-https targets show their scheme too, so a private-use scheme such as
// com.evil.app://claude.ai cannot pass itself off as claude.ai.
const redirectTarget = (redirectUri) => {
  const url = new URL(redirectUri);
  if (url.protocol === 'https:') return url.host;
  return url.host ? `${url.protocol}//${url.host}` : url.protocol;
};

// What Bluesky sign-in asks for, in words, from the scope itself so it can't drift.
const SCOPE_WORDS = {
  'repo:org.itfti.profile': 'your profile', 'repo:org.itfti.project': 'projects', 'repo:org.itfti.theoryOfChange': 'theories of change',
  'repo:org.itfti.funding': 'funding entries', 'repo:org.itfti.contribution': 'your parts in projects',
  'repo:org.itfti.group': 'your guild', 'repo:org.itfti.supports': 'the projects your guild supports',
};
const listWords = (words) => words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words.at(-1)}` : words[0] || '';
export const accessLine = () => `Bluesky sign-in asks for access to ${listWords(SCOPE.split(' ').map((scope) => SCOPE_WORDS[scope]).filter(Boolean))}.`;

function consentPage({ clientName, redirectUri, consentId }) {
  const app = escapeHtml(clientName?.trim() || 'the app');
  return `${pageHead('Connect an app to ItFtI')}
<h1>Connect an app to your ItFtI profile</h1>
<p><strong>${escapeHtml(clientName?.trim() || 'an unnamed app')}</strong> wants to sign in with your Bluesky account. After you sign in it returns to <strong>${escapeHtml(redirectTarget(redirectUri))}</strong>.</p>
<form method="POST" action="/mcp/consent">
  <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
  <fieldset class="approval-choice">
    <legend>Where do you want to approve changes to your ItFtI records?</legend>
    <label class="publish-permission">
      <input type="radio" name="approval" value="browser" checked aria-describedby="approval-browser-help">
      <span>In this browser<span class="hint" id="approval-browser-help">ItFtI shows you each change on its own page before anything is written.</span></span>
    </label>
    <label class="publish-permission">
      <input type="radio" name="approval" value="chat" aria-describedby="approval-chat-help">
      <span>In ${app}<span class="hint" id="approval-chat-help">${app} can publish, change and remove your profile, projects, funding entries and your parts in projects after you approve in the chat. It’s expected to show you each exact change first. ItFtI can’t check that it does. New theory-of-change diagrams and moving a page to another account always come to this browser.</span></span>
    </label>
  </fieldset>
  <p>${escapeHtml(accessLine())}</p>
  <p>To stop chat approval later, ask ${app} to “Revoke my ItFtI publishing permission”, or open mcp.itfti.org/auth/chat-approval in this browser. You’ll stay signed in.</p>
  <div class="actions">
    <button type="submit" name="decision" value="allow">Continue</button>
    <button type="submit" name="decision" value="deny" class="deny">Cancel</button>
  </div>
</form>
${PAGE_END}`;
}

// Chromium applies form-action to the redirect after the consent POST too.
function identityConsentCsp(redirectUri) {
  const { origin, protocol } = new URL(redirectUri);
  const callback = origin === 'null' ? protocol : origin;
  // Omit query strings and reject URL hosts that contain CSP delimiters.
  return /^[a-z0-9+.:/[\]-]+$/i.test(callback) ? `${PAGE_CSP} ${callback}` : PAGE_CSP;
}

function identityConsentPage({ clientName, redirectUri, consentId, resource, did, signedInAs }) {
  return `${PAGE_HEAD}
<h1>Share your Bluesky identity</h1>
<p><strong>${escapeHtml(clientName?.trim() || 'An unnamed app')}</strong> wants to sign you in to <strong>${escapeHtml(resource)}</strong>. After sign-in you’ll return to <strong>${escapeHtml(redirectTarget(redirectUri))}</strong>.</p>
<p>This service will receive your Bluesky account identifier (DID). This sign-in gives it no permission to publish or change your profile.</p>
${did ? signedInAs
    ? `<p><strong>Signed in as:</strong> ${escapeHtml(signedInAs)}</p>`
    : '<p>You’re signed in on this browser, but your handle couldn’t be read. If this might not be your account, choose Use another account.</p>' : ''}
<form method="POST" action="/mcp/consent">
  <input type="hidden" name="consent_id" value="${escapeHtml(consentId)}">
  <div class="actions">
    <button type="submit" name="decision" value="allow">${did ? 'Share this identity' : 'Continue with Bluesky'}</button>
    <button type="submit" name="decision" value="deny" class="deny">Cancel</button>
    ${did ? '<button type="submit" name="decision" value="other_account" class="deny">Use another account</button>' : ''}
  </div>
</form>
${PAGE_END}`;
}

// The browser page where an account stops chat approval for every connected
// app at once, without asking the apps (itfti-server#67).
export function chatApprovalPage({ apps, stopped = false }) {
  const head = pageHead('Chat approval · ItFtI');
  const body = stopped
    ? '<p role="status">Chat approval is off. Every change now comes to this browser for approval.</p>'
    : apps.length
      ? `<p>These apps can publish changes to your ItFtI records after you approve in the chat:</p>
<ul>${apps.map((name) => `<li>${escapeHtml(name || 'An unnamed app')}</li>`).join('')}</ul>
<form method="POST" action="/auth/chat-approval">
  <div class="actions"><button type="submit">Stop chat approval</button></div>
  <p class="hint">They stay connected. Every change then comes to this browser for approval.</p>
</form>`
      : '<p>No connected app can publish in chat. Every change comes to this browser for approval.</p>';
  return `${head}
<h1>Chat approval</h1>
${body}
${PAGE_END}`;
}

// Both entry points need the same autocomplete and CSP: form-action 'self'
// can block the browser's redirect from a submitted form to the account server.
export function sendHandlePage(res, { flowId, allowProfileUpdates, allowTextPublishing, resource, handle = '', error, returnPath, clientName = '' }) {
  const browser = returnPath !== undefined;
  const updatePermission = allowTextPublishing
    ? `${escapeHtml(clientName.trim() || 'The connected app')} can publish, change and remove your ItFtI records after you approve in the chat. Some changes still come to this browser.`
    : allowProfileUpdates
    ? 'The connected app can publish updates to your existing profile. It is responsible for asking for your approval before it publishes.'
    : 'You review and confirm updates in your browser.';
  const description = error ? 'handle-error bluesky-handle-example handle-search-status' : 'bluesky-handle-example handle-search-status';
  return sendPage(res, `${PAGE_HEAD}
<h1>Sign in to ItFtI</h1>
<p>${browser ? 'Enter your Bluesky handle to continue.' : 'After you sign in on Bluesky, you’ll return to the connected app.'}</p>
${browser ? '' : resource
    ? `<p>Signing in shares your Bluesky DID with <strong>${escapeHtml(resource)}</strong>. It gives no permission to publish or change your profile.</p>`
    : `<p><strong>Publishing approvals:</strong> ${updatePermission}</p>`}
${resource ? '' : `<p>${escapeHtml(accessLine())}</p>`}
<form method="${browser ? 'GET' : 'POST'}" action="${browser ? '/auth/login' : '/mcp/handle'}">
  ${browser
    ? `<input type="hidden" name="return" value="${escapeHtml(returnPath)}">`
    : `<input type="hidden" name="flow_id" value="${escapeHtml(flowId)}">`}
  <div id="handle-field">
  <label for="bluesky-handle"><strong>Your Bluesky handle</strong></label>
  <input type="text" id="bluesky-handle" name="handle" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="2048" aria-describedby="${description}"${error ? ' aria-invalid="true"' : ''} value="${escapeHtml(handle)}" required${browser || error ? ' autofocus' : ''}>
  <ul id="handle-suggestions" class="handle-suggestions" role="listbox" aria-label="Matching Bluesky accounts" hidden></ul>
  ${error ? `<p id="handle-error" class="field-error" role="alert">${escapeHtml(error)}</p>` : ''}
  <p id="bluesky-handle-example" class="hint">Such as name.bsky.social.<span id="handle-search-help" hidden> Type your name to find it, and choosing it continues to sign-in.</span> Just made your account? Type the full handle Bluesky gave you.</p>
  <p id="handle-search-status" class="hint" aria-live="polite"></p>
  </div>
  <div class="actions">
    <button type="submit">Sign in with Bluesky</button>
    ${browser ? '' : '<button type="submit" name="decision" value="deny" class="deny" formnovalidate>Cancel</button>'}
  </div>
</form>
<script type="module" src="${SIGN_IN_ASSETS}/handle-autocomplete.js" data-directory="${HANDLE_DIRECTORY}" id="handle-autocomplete"></script>
${PAGE_END}`, { csp: HANDLE_PAGE_CSP });
}

// A grant that was in flight when the person signed out. It answers invalid_grant and mints nothing.
class GrantRevoked extends Error {}

export function createMcpOauth({
  store, publicBaseUrl, jwtSecret, externalTokens, logger = console,
  getAtprotoClient, getIdentityClient, getBrowserSession, limiters = {}, now = Date.now,
  fetch: fetchImpl = globalThis.fetch,
}) {
  const pass = (req, res, next) => next();
  const limitRegister = limiters.register || pass;
  const limitFlow = limiters.flow || pass;

  const clients = createClientRegistry({ map: new Map(), store, now });
  // id -> { kind, mcpClientId, redirectUri, codeChallenge, clientState, createdAt }
  // kind 'consent': shown to the person; 'allowed': consent given, waiting for a handle;
  // 'atproto': the key is the app state given to the ATProto library, completed by the callback.
  const pendingAuths = new Map();
  store.register('mcp-pending-auths', pendingAuths, { encrypted: true });
  // code -> { mcpClientId, did, codeChallenge, redirectUri, createdAt }. The DID rides on the
  // code and is bound to the client only when the code is exchanged.
  const authCodes = new Map();
  store.register('mcp-auth-codes', authCodes, { encrypted: true });
  const issuing = new Set(); // one token issuance at a time per client, across both audiences
  // did -> stamp of the person's last sign-out (ms, always rising per DID). An access token carries
  // the stamp that was current when it was minted (claim "so") and is void once the stamp moves on.
  const signedOutAt = new Map();
  // Token expiry is checked in whole seconds and accepts the expiry second.
  const signOutExpired = (stamp) => stamp < now() - (ACCESS_TTL_S + 1) * 1000;
  store.register('mcp-signed-out', signedOutAt, {
    encrypted: true,
    shouldPrune: signOutExpired,
  });
  // did -> number of sign-outs since this process started; lets a grant in flight notice one.
  const signOutCount = new Map();
  const signOutEpoch = crypto.randomUUID();
  let signOutSequence = 0;
  const signOutGeneration = (did) => did === undefined ? signOutSequence : (signOutCount.get(did) ?? 0);

  const refreshHash = (token) => crypto.createHash('sha256').update(token).digest('hex');
  const profileResource = `${publicBaseUrl}/mcp`;
  const isProfileResource = (resource) => resource === undefined || resource === profileResource;
  const isExternalResource = (resource) => externalTokens != null && resource === externalTokens.resource;
  const hasExternalScope = (scope) => externalTokens != null && typeof scope === 'string' &&
    scope.split(/\s+/).includes(externalTokens.scope);

  // Legacy profile grants have no stored resource. External grants always carry
  // the exact resource and scope that were active when the person consented.
  const grantMatches = (grant, resource) => grant.resource === undefined
    ? isProfileResource(resource)
    : isExternalResource(resource) && grant.resource === resource && grant.scope === externalTokens.scope;

  function targetError(resource, scope) {
    if (isProfileResource(resource)) {
      return hasExternalScope(scope) || (scope !== undefined && typeof scope !== 'string') ? 'invalid_scope' : null;
    }
    if (!isExternalResource(resource)) return 'invalid_target';
    return scope === undefined || scope === externalTokens.scope ? null : 'invalid_scope';
  }

  function mintAccessToken({ did, clientId, profileUpdateGrant, profileTokenEpoch }) {
    return signToken(jwtSecret, {
      sub: did, iss: publicBaseUrl, aud: publicBaseUrl, client_id: clientId, mcp_client_id: clientId,
      so: signedOutAt.get(did) ?? 0,
      ...(profileTokenEpoch && { profile_token_epoch: profileTokenEpoch }),
      ...(profileUpdateGrant && { profile_update_grant: profileUpdateGrant }),
    }, ACCESS_TTL_S);
  }

  async function issueTokens(client, { did, allowProfileUpdates, allowTextPublishing, resource, rotating = false }) {
    const external = resource !== undefined;
    const tokens = external ? externalTokens : null;
    const externalAccessToken = tokens?.sign({ did, clientId: client.client_id, now: now() });
    const refreshToken = crypto.randomBytes(32).toString('base64url');
    const signOutsBefore = signOutCount.get(did) ?? 0;
    const previousExternal = client.externalRefresh;
    const previousHash = client.refreshTokenHash;
    const previousExpiry = client.refreshTokenExpiresAt;
    const previousDid = client.refreshDid;
    const previousUsed = client.usedRefreshTokens;
    const newHash = refreshHash(refreshToken);
    const refresh = {
      refreshTokenHash: newHash,
      refreshTokenExpiresAt: now() + REFRESH_LIFETIME_MS,
      refreshDid: did, // refreshed tokens are minted for this DID only
    };
    const previousGrant = external ? previousExternal : client;
    if (rotating) {
      const used = Object.entries(previousGrant.usedRefreshTokens ?? {}).filter(([, expiresAt]) => expiresAt > now());
      refresh.usedRefreshTokens = Object.fromEntries(used);
      refresh.usedRefreshTokens[previousGrant.refreshTokenHash] = previousGrant.refreshTokenExpiresAt;
    }
    if (external) {
      client.externalRefresh = { ...refresh, resource, scope: tokens.scope };
    } else {
      delete client.usedRefreshTokens;
      Object.assign(client, refresh);
    }
    // Only a new browser consent can enable publishing. A new grant cannot
    // upgrade access tokens or approve drafts already issued to this client.
    if (!external && allowProfileUpdates !== undefined) {
      if (allowProfileUpdates) client.profileUpdateGrant = crypto.randomUUID();
      else delete client.profileUpdateGrant;
      if (allowProfileUpdates && allowTextPublishing === true) client.textPublishing = true;
      else delete client.textPublishing;
    }
    const profileUpdateGrant = client.profileUpdateGrant;
    clients.markDirty();
    const currentHash = () => (external ? client.externalRefresh : client)?.refreshTokenHash;
    const signedOut = () => (signOutCount.get(did) ?? 0) !== signOutsBefore;
    issuing.add(client.client_id);
    try {
      await store.saveNow({ strict: true });
    } catch (error) {
      if (signedOut()) throw new GrantRevoked();
      if (currentHash() === newHash) {
        if (external) {
          client.externalRefresh = previousExternal;
        } else {
          client.refreshTokenHash = previousHash;
          client.refreshTokenExpiresAt = previousExpiry;
          client.refreshDid = previousDid;
          client.usedRefreshTokens = previousUsed;
          if (allowProfileUpdates === true && client.profileUpdateGrant === profileUpdateGrant) {
            delete client.profileUpdateGrant;
            delete client.textPublishing;
          }
        }
        clients.markDirty();
      }
      throw error;
    } finally {
      issuing.delete(client.client_id);
    }
    // A sign-out can land while the save above is waiting. It clears the refresh state, so
    // if this grant's state is gone, or a sign-out was counted, mint nothing.
    if (currentHash() !== newHash || client.did !== did || signedOut()) {
      throw new GrantRevoked();
    }
    return {
      access_token: external
        ? externalAccessToken
        : mintAccessToken({
          did, clientId: client.client_id,
          profileUpdateGrant: client.profileUpdateGrant === profileUpdateGrant ? profileUpdateGrant : undefined,
          profileTokenEpoch: client.profileTokenEpoch,
        }),
      token_type: 'Bearer',
      expires_in: external ? tokens.expiresIn : ACCESS_TTL_S,
      refresh_token: refreshToken,
      ...(external && { scope: tokens.scope }),
    };
  }

  // Returns { did, clientId } for a token this service minted for itself and
  // whose client registration and DID binding still exist, else null. Both
  // lookups used to fail silently in Avails; say which one it was, unless `quiet`.
  function verifyMcpToken(token, { quiet = false } = {}) {
    if (!isString(token)) return null;
    const warn = (message) => {
      if (!quiet) logger.warn(message);
    };
    try {
      const claims = verifyToken(jwtSecret, token, { issuer: publicBaseUrl, audience: publicBaseUrl });
      const signOutStamp = signedOutAt.get(claims.sub);
      const tokenStamp = claims.so ?? 0;
      // A swept stamp can still appear on a token minted after that sign-out.
      const wrongStamp = signOutStamp === undefined
        ? tokenStamp !== 0 && !signOutExpired(tokenStamp)
        : tokenStamp !== signOutStamp;
      if (wrongStamp) {
        warn('MCP auth: token rejected: issued before the person signed out');
        return null;
      }
      const clientId = claims.mcp_client_id || claims.client_id;
      const client = clients.get(clientId);
      if (!client) {
        warn(`MCP auth: no client registered for ${clientId} (token is valid): registration lost?`);
        return null;
      }
      if (!client.did || client.did !== claims.sub) {
        warn(
          `MCP auth: client ${clientId} is bound to ${client.did === null ? 'no DID' : client.did}` +
            `, token claims ${claims.sub}: DID binding lost or mismatched`,
        );
        return null;
      }
      if (client.profileTokenEpoch !== claims.profile_token_epoch) return null;
      const context = { did: claims.sub, clientId };
      if (client.profileUpdateGrant && client.profileUpdateGrant === claims.profile_update_grant) {
        context.profileUpdateGrant = client.profileUpdateGrant;
      }
      return context;
    } catch (err) {
      warn(`MCP auth: token rejected: ${err.message}`);
      return null;
    }
  }

  function canPublishProfileUpdate({ did, clientId, profileUpdateGrant }) {
    const client = clients.get(clientId);
    return !!profileUpdateGrant && client?.did === did && client.profileUpdateGrant === profileUpdateGrant;
  }

  function canPublishText(ctx) {
    return canPublishProfileUpdate(ctx) && clients.get(ctx.clientId).textPublishing === true;
  }

  async function revokeProfileUpdates({ did, clientId, profileUpdateGrant }) {
    const client = clients.get(clientId);
    if (!client || client.did !== did) return false;
    if (client.profileUpdateGrant && client.profileUpdateGrant !== profileUpdateGrant) return false;
    delete client.profileUpdateGrant;
    delete client.textPublishing;
    clients.markDirty();
    // Cancel unfinished consent flows too, so an older authorization cannot
    // turn publishing back on when it finishes.
    for (const [id, flow] of pendingAuths) {
      if (flow.mcpClientId === clientId && flow.resource === undefined) dropPending(id);
    }
    for (const [code, entry] of authCodes) {
      if (entry.mcpClientId === clientId && entry.allowProfileUpdates) {
        authCodes.delete(code);
        store.markDirty('mcp-auth-codes');
      }
    }
    return (await store.saveNow()) !== false;
  }

  // Sign-out: no refresh token for this DID works any more, access tokens issued up to now
  // are rejected, every client bound to the DID is unbound (so the person can sign in with
  // another account there), and the codes and pending flows that could re-bind them are
  // dropped. A client still bound, with no sign-out, keeps refusing a different DID.
  async function revokeDid(did) {
    signedOutAt.set(did, Math.max(now(), (signedOutAt.get(did) ?? 0) + 1));
    signOutCount.set(did, ++signOutSequence);
    store.markDirty('mcp-signed-out');
    const unbound = new Set();
    for (const client of clients.list()) {
      if (client.did === did || client.refreshDid === did || client.externalRefresh?.refreshDid === did) {
        delete client.refreshTokenHash;
        delete client.refreshTokenExpiresAt;
        delete client.refreshDid;
        delete client.usedRefreshTokens;
        delete client.externalRefresh;
        if (client.did === did) {
          clients.unbind(client.client_id);
          unbound.add(client.client_id);
        }
      }
    }
    for (const [code, entry] of authCodes) {
      if (entry.did === did || unbound.has(entry.mcpClientId)) authCodes.delete(code);
    }
    for (const [id, entry] of pendingAuths) {
      if (unbound.has(entry.mcpClientId) || entry.browserDid === did) pendingAuths.delete(id);
    }
    store.markDirty('mcp-auth-codes');
    store.markDirty('mcp-pending-auths');
    clients.markDirty();
    await store.saveNow({ strict: true });
  }

  function addPending(record, createdAt = now()) {
    sweep(pendingAuths, PENDING_TTL_MS, now);
    const id = (record.kind === 'atproto' ? MCP_STATE_PREFIX : '') + crypto.randomBytes(16).toString('hex');
    pendingAuths.set(id, { ...record, createdAt });
    store.markDirty('mcp-pending-auths');
    return id;
  }

  function dropPending(id) {
    if (!pendingAuths.delete(id)) return false;
    store.markDirty('mcp-pending-auths');
    return true;
  }

  // Looks up a pending record of one kind; expired records are removed.
  function peekPending(id, kind) {
    const pending = isString(id) ? pendingAuths.get(id) : undefined;
    if (!pending || pending.kind !== kind) return null;
    if (pending.createdAt < now() - PENDING_TTL_MS) {
      dropPending(id);
      return null;
    }
    return pending;
  }

  // The consent and handle POSTs must come from our own pages in the browser that
  // fetched the consent page: same Origin (or same-origin fetch metadata) and the
  // flow cookie matching the nonce stored on the pending record. Without this a
  // cross-site form could replay a flow id the attacker obtained server-side.
  const sameOrigin = (req) => isSameOrigin(req, publicBaseUrl);

  // Lax, not Strict: the return from Bluesky comes from another site. Set again at every
  // step, because each step gives its pending record a new time limit.
  function setFlowCookie(res, nonce) {
    res.cookie(FLOW_COOKIE, nonce, { httpOnly: true, secure: true, sameSite: 'lax', maxAge: PENDING_TTL_MS, path: '/' });
  }

  function nonceMatches(req, pending) {
    const given = req.cookies?.[FLOW_COOKIE];
    if (!isString(given) || !isString(pending.nonce)) return false;
    const a = Buffer.from(given);
    const b = Buffer.from(pending.nonce);
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // Returns the pending record when the request is bound to it, else answers 403/400.
  function boundPending(req, res, id, kind) {
    if (!sameOrigin(req)) {
      sendSignInRestart(res, 'This page couldn’t continue sign-in.', 403);
      return null;
    }
    const pending = peekPending(id, kind);
    if (!pending || !nonceMatches(req, pending)) {
      sendSignInRestart(res, 'This sign-in has expired or was opened in another browser.');
      return null;
    }
    return pending;
  }

  const clientRedirect = (pending, params) => {
    const url = new URL(pending.redirectUri);
    url.searchParams.set('state', pending.clientState);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    return url.toString();
  };

  // Checks a return from Bluesky before its code is exchanged. Returns null when it is not an
  // MCP sign-in, else { error }, where error is null if this browser may finish it. A refusal
  // uses nothing up, so the right browser can still finish. `appState` is the state we gave
  // the ATProto library, not the one in the callback URL, which the library makes itself.
  function checkMcpCallback(req, appState) {
    if (!isString(appState) || !appState.startsWith(MCP_STATE_PREFIX)) return null;
    const pending = peekPending(appState, 'atproto');
    if (!pending || !grantMatches(pending, pending.resource)) return { error: 'sign_in_expired' };
    return { error: nonceMatches(req, pending) ? null : 'sign_in_not_started_here' };
  }

  // A failed provider return can go back to the handle step for the time left on the flow.
  function retryMcpCallback(res, appState) {
    const pending = peekPending(appState, 'atproto');
    if (!pending || !grantMatches(pending, pending.resource)) return sendSignInRestart(res);
    dropPending(appState);
    const { handle = '', ...flow } = pending;
    const flowId = addPending({ ...flow, kind: 'allowed' }, pending.createdAt);
    return sendHandlePage(res.status(400), {
      flowId, allowProfileUpdates: pending.allowProfileUpdates === true, allowTextPublishing: pending.allowTextPublishing,
      resource: pending.resource, clientName: clients.get(pending.mcpClientId)?.client_name || '', handle: isString(handle) ? handle : '',
      error: 'Bluesky sign-in didn’t finish. Enter your handle to try again.',
    });
  }

  // If `state` belongs to an MCP flow, issues a one-time code carrying the DID and
  // returns its outcome and redirect URL. Otherwise returns null. The DID is
  // NOT bound to the client here: anyone who knows a client_id can start a flow, so
  // binding happens at token exchange and never changes afterwards.
  function completeMcpCallback(state, did) {
    if (!isString(state)) return null;
    const pending = pendingAuths.get(state);
    if (!pending || pending.kind !== 'atproto') return null;
    dropPending(state);

    return finishConsent(pending, did);
  }

  function finishConsent(pending, did) {
    // A previously unbound client's DID may only become known after the callback.
    const lastSignOut = signedOutAt.get(did);
    const signedOutSinceStart = pending.signOutEpoch === signOutEpoch
      ? signOutGeneration(did) > pending.signOutSequence
      : lastSignOut !== undefined && lastSignOut >= (pending.startedAt ?? pending.createdAt);
    if (signedOutSinceStart || pending.createdAt < now() - PENDING_TTL_MS || !grantMatches(pending, pending.resource)) {
      return { redirect: clientRedirect(pending, { error: 'access_denied' }), acceptGrant: false };
    }
    const client = clients.get(pending.mcpClientId);
    if (!client) {
      logger.warn(`MCP callback: client ${pending.mcpClientId} is no longer registered`);
      return { redirect: clientRedirect(pending, { error: 'access_denied' }), acceptGrant: false };
    }
    const code = crypto.randomBytes(32).toString('hex');
    sweep(authCodes, CODE_TTL_MS, now);
    authCodes.set(code, {
      mcpClientId: pending.mcpClientId,
      did,
      codeChallenge: pending.codeChallenge,
      redirectUri: pending.redirectUri,
      allowProfileUpdates: pending.allowProfileUpdates === true,
      allowTextPublishing: pending.allowTextPublishing === true,
      resource: pending.resource,
      scope: pending.scope,
      createdAt: now(),
    });
    store.markDirty('mcp-auth-codes');
    return { redirect: clientRedirect(pending, { code }), acceptGrant: !client.did || client.did === did };
  }

  const router = Router();
  router.use(SIGN_IN_ASSETS, express.static(fileURLToPath(new URL('./sign-in-assets/', import.meta.url)), { index: false }));

  router.get('/.well-known/oauth-protected-resource', (req, res) => {
    res.json({
      resource: profileResource,
      authorization_servers: [publicBaseUrl],
      bearer_methods_supported: ['header'],
      ...(externalTokens && { scopes_supported: PROFILE_SCOPES }),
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
      scopes_supported: [...PROFILE_SCOPES, ...(externalTokens ? [externalTokens.scope] : [])],
      ...(externalTokens && { jwks_uri: `${publicBaseUrl}/.well-known/jwks.json` }),
    });
  });

  if (externalTokens) {
    router.get('/.well-known/jwks.json', (req, res) => res.json(externalTokens.jwks));
  }

  router.post('/mcp/register', limitRegister, express.json({ limit: '16kb' }), (req, res) => {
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
        client_name: typeof client_name === 'string' ? client_name.slice(0, 100) : '',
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
  }, oauthRequestError);

  // Step 1: validate, then ask the person whether to let this client sign in.
  // The account signed in on this browser, named by its handle. Bluesky's
  // public profile says which handle; a failure leaves the page unnamed.
  async function readHandle(did) {
    try {
      const url = `${PROFILE_READER}?${new URLSearchParams({ actor: did })}`;
      const response = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(2500) });
      const data = response.ok ? await response.json() : null;
      return data?.did === did ? handleOf(data) : '';
    } catch {
      return '';
    }
  }

  router.get('/mcp/authorize', limitFlow, async (req, res) => {
    const { response_type, client_id, redirect_uri, state, code_challenge, code_challenge_method, resource, scope } = req.query;
    if (![response_type, client_id, redirect_uri, state, code_challenge].every(isString)) {
      return res.status(400).json({ error: 'Missing required OAuth parameters (response_type, client_id, redirect_uri, state, code_challenge)' });
    }
    if (!validChallenge(code_challenge)) {
      return res.status(400).json({ error: 'invalid_request', error_description: 'Invalid PKCE code challenge' });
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
    const error = targetError(resource, scope);
    if (error) return res.status(400).json({ error });
    const external = isExternalResource(resource);
    if (external && code_challenge_method !== 'S256') {
      return res.status(400).json({ error: 'invalid_request', error_description: 'code_challenge_method=S256 is required' });
    }
    const browserDid = external ? getBrowserSession(req)?.did : undefined;
    // One nonce per browser: reuse a valid cookie so concurrent flows in one browser coexist.
    const existing = req.cookies?.[FLOW_COOKIE];
    const nonce = typeof existing === 'string' && /^[A-Za-z0-9_-]{22}$/.test(existing)
      ? existing
      : crypto.randomBytes(16).toString('base64url');
    const consentId = addPending({
      kind: 'consent', mcpClientId: client_id, redirectUri: redirect_uri, codeChallenge: code_challenge, clientState: state, nonce,
      startedAt: now(), signOutEpoch, signOutSequence,
      ...(external && { resource, scope: externalTokens.scope, browserDid }),
    });
    setFlowCookie(res, nonce);
    const page = { clientName: mcpClient.client_name, redirectUri: redirect_uri, consentId };
    if (external) {
      const signedInAs = browserDid ? await readHandle(browserDid) : '';
      return sendPage(res, identityConsentPage({ ...page, resource, did: browserDid, signedInAs }), {
        csp: identityConsentCsp(redirect_uri),
      });
    }
    return sendPage(res, consentPage(page));
  });

  // Step 2: Continue or Cancel. The consent id is a single-use secret from the page above,
  // so a cross-site form cannot forge it.
  router.post('/mcp/consent', limitFlow, express.urlencoded({ extended: false, limit: '4kb' }), (req, res) => {
    const { consent_id, decision, allow_profile_updates, allow_text_publishing } = req.body || {};
    const pending = boundPending(req, res, consent_id, 'consent');
    if (!pending) return;
    dropPending(consent_id); // single use, whatever the decision
    const external = pending.resource !== undefined;
    if (!grantMatches(pending, pending.resource)) return sendSignInRestart(res);
    const proceed = external
      ? decision === 'allow' || (decision === 'other_account' && pending.browserDid)
      : decision === 'allow' || decision === 'allow_profile_updates';
    if (!proceed) {
      return res.redirect(clientRedirect(pending, { error: 'access_denied' }));
    }
    if (external && pending.browserDid && decision === 'allow') {
      if (getBrowserSession(req)?.did !== pending.browserDid) {
        return sendSignInRestart(res, 'Your signed-in account changed. Start again to choose which identity to share.');
      }
      return res.redirect(finishConsent(pending, pending.browserDid).redirect);
    }
    // An already-open consent page can still opt in to the narrower profile-update grant.
    // The two-choice consent sends approval=chat; an older open page sends the checkbox.
    const allowTextPublishing = !external && (req.body?.approval === 'chat' || allow_text_publishing === 'yes');
    const allowProfileUpdates = !external && (allowTextPublishing || decision === 'allow_profile_updates' || allow_profile_updates === 'yes');
    const flowId = addPending({ ...pending, kind: 'allowed', allowProfileUpdates, allowTextPublishing });
    setFlowCookie(res, pending.nonce);
    return sendHandlePage(res, { flowId, allowProfileUpdates, allowTextPublishing, resource: pending.resource, clientName: clients.get(pending.mcpClientId)?.client_name || '' });
  });

  // Step 3: cancel or start the ATProto sign-in for the handle given.
  router.post('/mcp/handle', limitFlow, express.urlencoded({ extended: false, limit: '4kb' }), async (req, res) => {
    const { flow_id, handle, decision } = req.body || {};
    const allowed = boundPending(req, res, flow_id, 'allowed');
    if (!allowed) return;
    if (!grantMatches(allowed, allowed.resource)) {
      dropPending(flow_id);
      return sendSignInRestart(res);
    }
    if (decision === 'deny') {
      dropPending(flow_id);
      return res.redirect(clientRedirect(allowed, { error: 'access_denied' }));
    }
    const typed = cleanHandle(handle);
    const retry = (status, error) => {
      if (!peekPending(flow_id, 'allowed')) return sendSignInRestart(res);
      return sendHandlePage(res.status(status), {
        flowId: flow_id, allowProfileUpdates: allowed.allowProfileUpdates === true, allowTextPublishing: allowed.allowTextPublishing,
        resource: allowed.resource, handle: typed, error, clientName: clients.get(allowed.mcpClientId)?.client_name || '',
      });
    };
    if (!typed) return retry(400, 'Enter your Bluesky handle to continue.');
    try {
      const external = allowed.resource !== undefined;
      const oauthClient = await (external ? getIdentityClient() : getAtprotoClient());
      // The typed handle rides along, so a failed return from Bluesky can offer it again.
      const internalState = addPending({ ...allowed, kind: 'atproto', handle: typed });
      let authUrl;
      try {
        authUrl = await oauthClient.authorize(typed, { state: internalState, scope: external ? IDENTITY_SCOPE : SCOPE });
      } catch (err) {
        dropPending(internalState);
        logger.warn(`MCP authorize: sign-in could not start (${err.name || 'error'})`);
        return retry(400, 'Couldn’t start Bluesky sign-in. Check your handle and try again.');
      }
      // Cancel or another sign-in may have already used this flow while authorize was waiting.
      if (!dropPending(flow_id)) {
        dropPending(internalState);
        return sendSignInRestart(res);
      }
      setFlowCookie(res, allowed.nonce);
      res.redirect(authUrl.toString());
    } catch (err) {
      logger.error(`MCP authorize error: ${err.name || 'error'}`);
      return retry(500, 'Sign-in is temporarily unavailable. Try again in a moment.');
    }
  });

  async function revokeReusedGrant(client, external) {
    if (external) {
      client.externalRefresh = { refreshTokenExpiresAt: client.externalRefresh.refreshTokenExpiresAt };
    } else {
      delete client.refreshTokenHash;
      delete client.refreshDid;
      delete client.usedRefreshTokens;
      delete client.profileUpdateGrant;
      delete client.textPublishing;
      client.profileTokenEpoch = crypto.randomUUID();
    }
    clients.markDirty();
    if (await store.saveNow() === false) throw new Error('Could not save refresh grant revocation');
  }

  router.post('/mcp/token', express.urlencoded({ extended: false, limit: '16kb' }), async (req, res) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    try {
      const { grant_type, code, client_id, redirect_uri, code_verifier, refresh_token, resource, scope } = req.body || {};
      const error = targetError(resource, scope);
      if (error) return res.status(400).json({ error });

      if (grant_type === 'refresh_token') {
        const client = clients.get(client_id);
        const external = isExternalResource(resource);
        const grant = external ? client?.externalRefresh : client;
        if (!client?.did || !grant || grant.refreshDid !== client.did || !isString(refresh_token) ||
          !grant.refreshTokenHash || !Number.isFinite(grant.refreshTokenExpiresAt) ||
          grant.refreshTokenExpiresAt <= now() || issuing.has(client_id)) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        if (!grantMatches(grant, resource)) return res.status(400).json({ error: 'invalid_target' });
        const hash = refreshHash(refresh_token);
        if (grant.usedRefreshTokens?.[hash] > now()) {
          await revokeReusedGrant(client, external);
          return res.status(400).json({ error: 'invalid_grant' });
        }
        const presented = Buffer.from(hash, 'hex');
        const stored = Buffer.from(grant.refreshTokenHash, 'hex');
        if (presented.length !== stored.length || !crypto.timingSafeEqual(presented, stored)) {
          return res.status(400).json({ error: 'invalid_grant' });
        }
        return res.json(await issueTokens(client, { did: grant.refreshDid, resource: grant.resource, rotating: true }));
      }

      if (grant_type !== 'authorization_code') {
        return res.status(400).json({ error: 'unsupported_grant_type', error_description: 'Only authorization_code is supported' });
      }
      if (![code, client_id, redirect_uri, code_verifier].every(isString)) {
        return res.status(400).json({ error: 'invalid_request', error_description: 'code, client_id, redirect_uri, and code_verifier required' });
      }

      const authCode = authCodes.get(code);
      if (!authCode || authCode.createdAt < now() - CODE_TTL_MS) {
        authCodes.delete(code);
        store.markDirty('mcp-auth-codes');
        return res.status(400).json({ error: 'invalid_grant', error_description: 'Invalid or expired authorization code' });
      }
      authCodes.delete(code); // one-time, whatever happens next
      store.markDirty('mcp-auth-codes');

      if (authCode.mcpClientId !== client_id) {
        return res.status(403).json({ error: 'invalid_client', error_description: 'Client ID mismatch' });
      }
      if (authCode.redirectUri !== redirect_uri) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
      }
      const expected = crypto.createHash('sha256').update(code_verifier).digest('base64url');
      if (expected !== authCode.codeChallenge) {
        return res.status(400).json({ error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      if (!grantMatches(authCode, resource)) return res.status(400).json({ error: 'invalid_target' });
      const client = clients.get(client_id);
      if (!client || issuing.has(client_id)) return res.status(400).json({ error: 'invalid_grant' });
      // Bind on the first exchange; never rebind to a different DID.
      const previousDid = client.did;
      if (previousDid && previousDid !== authCode.did) {
        logger.warn(`MCP token: client ${client_id} is bound to ${previousDid}; refused a code for ${authCode.did}`);
        return res.status(400).json({ error: 'invalid_grant' });
      }
      if (!previousDid) clients.bindDid(client_id, authCode.did);
      try {
        return res.json(await issueTokens(client, {
          did: authCode.did,
          allowProfileUpdates: authCode.allowProfileUpdates === true,
          allowTextPublishing: authCode.allowTextPublishing === true,
          resource: authCode.resource,
        }));
      } catch (error) {
        if (error instanceof GrantRevoked) throw error; // a sign-out unbound the client: leave it so
        client.did = previousDid;
        clients.markDirty();
        throw error;
      }
    } catch (err) {
      if (err instanceof GrantRevoked) return res.status(400).json({ error: 'invalid_grant' });
      logger.error(`MCP token error: ${err.name || 'error'}`);
      res.status(500).json({ error: 'server_error' });
    }
  }, oauthRequestError);

  // Connected apps that can publish in chat for this account, and a way to stop them all.
  const chatApprovalApps = (did) => clients.list()
    .filter((client) => client.did === did && client.textPublishing === true && client.profileUpdateGrant)
    .map((client) => ({ clientId: client.client_id, name: client.client_name || '', grant: client.profileUpdateGrant }));
  async function stopChatApproval(did) {
    for (const { clientId, grant } of chatApprovalApps(did)) await revokeProfileUpdates({ did, clientId, profileUpdateGrant: grant });
  }

  // The name a connected app registered with, for confirmation pages. '' when unknown.
  const clientName = (clientId) => {
    const name = clients.get(clientId)?.client_name;
    return typeof name === 'string' ? name.trim() : '';
  };

  return { router, clientName, checkMcpCallback, retryMcpCallback, completeMcpCallback, verifyMcpToken, revokeDid, signOutGeneration, canPublishProfileUpdate, canPublishText, revokeProfileUpdates, chatApprovalApps, stopChatApproval };
}
