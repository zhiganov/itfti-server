// Ported from Citizen-Infra/avails server/src/mcp/handler.js (AGPL-3.0).
// Dropped: the shared service credential and every Avails tool. Auth comes from
// auth.verifyMcpToken; the tools come from ./tools.js.
import express, { Router } from 'express';
import rateLimit from 'express-rate-limit';
import { bearerFrom } from '../auth/index.js';
import { BASE_SCOPE, SERVER_SCOPE } from '../auth/scope.js';
import { createTelemetry } from '../telemetry.js';
import { ScopeRequiredError, ToolError, buildReadTools, validateArgs } from './tools.js';

const PROTOCOL_VERSION = '2025-11-25';
const SERVER_NAME = 'itfti';
const BODY_LIMIT = '64kb';
const WINDOW_MS = 60 * 1000;
const ANONYMOUS_PER_WINDOW = 60;
const AUTHENTICATED_PER_WINDOW = 240;
const APPROVAL_INSTRUCTIONS = 'Show the signed-in account and exact field-level diff, project draft, or removal list. Wait for the person to explicitly approve that draft before using its updateId with profile_publish_update or its approvalId with profile_confirm_removal or project_confirm. If the preview is unchanged, there is nothing to publish. If it has a confirmUrl, the person approves in their browser. If a draft expires or the record changes, prepare a fresh preview and ask again.';

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value) => [{ type: 'text', text: value }];
const REQUEST_SIGNAL = Symbol('mcp request signal');

// Caller-controlled text goes into log lines only without control characters and cut short.
const forLog = (value) => String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '').slice(0, 100);

// securitySchemes tells ChatGPT (OpenAI Apps SDK) that each tool needs sign-in and which
// scopes. It is sent in _meta and top level, as OpenAI's docs show both.
// The title is sent top level and in annotations, where clients read it.
const publicTool = ({ name, description, inputSchema, annotations, scopes = [BASE_SCOPE] }) => {
  const securitySchemes = [{ type: 'oauth2', scopes }];
  return { name, ...(annotations?.title && { title: annotations.title }), description, inputSchema, annotations, securitySchemes, _meta: { securitySchemes } };
};
// An auth-param quoted-string (RFC 9110): backslash-escape quotes and backslashes.
const quoted = (value) => `"${String(value).replace(/["\\]/g, '\\$&')}"`;

export function createMcpRouter({ auth, identity, profileIndex, projectIndex, fundingIndex, projects, publicBaseUrl, logger = console, tools, suppressed, rateLimits = {}, telemetry = createTelemetry() } = {}) {
  const registry = tools || buildReadTools({ identity, profileIndex, projectIndex, fundingIndex, projects, suppressed });
  const byName = new Map(registry.map((t) => [t.name, t]));
  const router = Router();

  // Every MCP request needs a valid token, so clients sign in when the connector is added
  // (#85). Public data stays readable through the app and the index API.
  // `quiet` only selects the rate budget, without logging a rejection twice.
  async function authContext(req, { quiet = false } = {}) {
    if (req.get('authorization') === undefined) return { did: null };
    const token = bearerFrom(req);
    if (!token || !auth?.verifyMcpToken) return { did: null, invalidToken: true };
    try {
      const verified = await auth.verifyMcpToken(token, { quiet });
      if (!verified?.did) return { did: null, invalidToken: true };
      const { did, clientId, profileUpdateGrant } = verified;
      return { did, clientId, ...(profileUpdateGrant && { profileUpdateGrant }) };
    } catch {
      return { did: null, invalidToken: true };
    }
  }

  // The MCP authorization spec's challenge: where the resource metadata is and which scopes to ask for.
  const resourceMetadata = `resource_metadata=${quoted(`${publicBaseUrl}/.well-known/oauth-protected-resource`)}`;
  const scopeParam = `scope=${quoted(SERVER_SCOPE)}`;
  function requireAuthentication(res, id, { invalidToken = false } = {}) {
    res.set('WWW-Authenticate', `Bearer ${resourceMetadata}, ${scopeParam}${invalidToken ? ', error="invalid_token"' : ''}`);
    return res.status(401).json(fail(id, -32001, invalidToken ? 'Invalid or expired access token' : 'Authentication required'));
  }
  // A signed-in connection whose sign-in lacks a permission the tool needs. Signing in again
  // always grants the whole server scope, so the challenge asks for all of it. RFC 6750 allows
  // only printable ASCII without quotes or backslashes in error_description.
  const insufficientScope = (message) =>
    `Bearer error="insufficient_scope", ${scopeParam}, ${resourceMetadata}, error_description="${message.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, '')}"`;
  // GET and DELETE answer only signed-in callers too.
  async function signedIn(req, res) {
    const ctx = await authContext(req);
    if (ctx.did) return true;
    requireAuthentication(res, null, { invalidToken: ctx.invalidToken === true });
    return false;
  }

  function validProtocol(req, res, { id = null, initialize = false } = {}) {
    const version = req.get('MCP-Protocol-Version');
    if (version === PROTOCOL_VERSION || (initialize && version === undefined)) return true;
    const reason = version === undefined ? 'MCP-Protocol-Version header is required after initialization' : 'Unsupported MCP-Protocol-Version';
    res.status(400).json(fail(id, -32600, `${reason}; supported: ${PROTOCOL_VERSION}`));
    return false;
  }

  let trustedOrigin = null;
  try {
    const url = new URL(publicBaseUrl);
    if (url.origin === publicBaseUrl) trustedOrigin = url.origin;
  } catch { /* A bad public URL must not stop native clients. */ }
  // This exact endpoint guard does not wrap the OAuth or confirmation routes.
  router.all('/mcp', (req, res, next) => {
    const abort = new AbortController();
    req[REQUEST_SIGNAL] = abort.signal;
    res.once('close', () => abort.abort());
    const origin = req.get('Origin');
    if (origin !== undefined && origin !== trustedOrigin) {
      return res.status(403).json(fail(null, -32000, 'Origin not allowed'));
    }
    next();
  });

  // Per IP, in two budgets: a valid token gets the larger one, so traffic without a token
  // cannot use up what a signed-in person needs. The 429 is a JSON-RPC error a client can read.
  // This check only picks the budget. It is quiet, so requests over the limit add nothing to the logs.
  const limit = (max) =>
    rateLimit({
      windowMs: rateLimits.windowMs ?? WINDOW_MS,
      limit: max,
      standardHeaders: 'draft-7',
      legacyHeaders: false,
      handler: (req, res) => res.status(429).json(fail(null, -32029, 'Too many requests. Wait a minute and try again.')),
    });
  const limitAnonymous = limit(rateLimits.anonymous ?? ANONYMOUS_PER_WINDOW);
  const limitAuthenticated = limit(rateLimits.authenticated ?? AUTHENTICATED_PER_WINDOW);
  const limitMcp = async (req, res, next) => {
    const { did } = await authContext(req, { quiet: true });
    return (did ? limitAuthenticated : limitAnonymous)(req, res, next);
  };

  router.get('/mcp', async (req, res) => {
    if (!await signedIn(req, res) || !validProtocol(req, res)) return;
    res.set('Allow', 'POST');
    res.status(405).json({ error: 'This MCP endpoint does not offer an SSE stream. Use POST for JSON-RPC.' });
  });
  router.delete('/mcp', async (req, res) => {
    if (!await signedIn(req, res) || !validProtocol(req, res)) return;
    res.set('Allow', 'POST');
    res.status(405).json({ error: 'This MCP endpoint is stateless. There is no session to end.' });
  });

  router.post('/mcp', limitMcp, express.json({ limit: BODY_LIMIT }), async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return res.status(400).json(fail(null, -32600, 'Invalid JSON-RPC request'));
    }
    const { id, method, params } = body;
    if (id !== undefined && typeof id !== 'string' && !Number.isSafeInteger(id)) {
      return res.status(400).json(fail(null, -32600, 'Invalid JSON-RPC request ID'));
    }
    // Checked now that the body has arrived: the person may have signed out meanwhile.
    // Every method needs sign-in, initialize and tools/list included, so a client that
    // connects without a token is sent to OAuth at once.
    const ctx = await authContext(req);
    if (!ctx.did) {
      if (!ctx.invalidToken) logger.info(`MCP ${forLog(method)} refused: no access token`);
      return requireAuthentication(res, id ?? null, { invalidToken: ctx.invalidToken === true });
    }
    // Like the log below, telemetry skips notifications: nothing runs for them.
    const notification = method.startsWith('notifications/') || id === undefined;
    const call = notification ? null : telemetry.start({ method, did: ctx.did, userAgent: req.get('user-agent') });
    if (call) res.once('close', () => call.end(res.writableFinished));
    if (!validProtocol(req, res, { id: id ?? null, initialize: method === 'initialize' })) return call?.refuse('unsupported_protocol');
    if (method.startsWith('notifications/') && id !== undefined) {
      return res.status(400).json(fail(id, -32600, 'Notifications must not include an ID'));
    }
    // A notification expects no answer: any notifications/* method, or a message with no id.
    // Nothing runs and nothing is logged for it.
    if (notification) return res.status(202).end();
    const toolName = method === 'tools/call' && typeof params?.name === 'string' ? params.name : null;
    logger.info(`MCP ${forLog(method)}${toolName ? ` ${forLog(toolName)}` : ''} (authenticated as ${ctx.did})`);

    switch (method) {
      case 'initialize':
        return res.json(ok(id, {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: '1.0.0' },
          ...(byName.has('profile_publish_update') && { instructions: APPROVAL_INSTRUCTIONS }),
        }));
      case 'ping':
        return res.json(ok(id, {}));
      case 'prompts/list':
        return res.json(ok(id, { prompts: [] }));
      case 'resources/list':
        return res.json(ok(id, { resources: [] }));
      case 'tools/list':
        return res.json(ok(id, { tools: registry.map(publicTool) }));
      case 'tools/call': {
        const tool = byName.get(toolName);
        if (!tool) {
          call.refuse('unknown_tool');
          return res.json(fail(id, -32602, `Unknown tool: ${String(params?.name).slice(0, 100)}`));
        }
        call.tool(tool.name);
        const args = params?.arguments ?? {};
        const invalid = validateArgs(tool.inputSchema, args);
        if (invalid) {
          call.refuse('invalid_arguments');
          return res.json(ok(id, { isError: true, content: text(invalid) }));
        }
        try {
          const result = await tool.handler(args, { ...ctx, signal: req[REQUEST_SIGNAL] });
          return res.json(ok(id, { content: text(typeof result === 'string' ? result : JSON.stringify(result)) }));
        } catch (err) {
          // A missing permission: the message as before, plus the challenge ChatGPT reads to
          // offer sign-in again. A tool result, not HTTP 403, so every client still shows the message.
          if (err instanceof ScopeRequiredError) {
            call.refuse('insufficient_scope');
            return res.json(ok(id, { isError: true, content: text(err.message), _meta: { 'mcp/www_authenticate': [insufficientScope(err.message)] } }));
          }
          call.fail(err instanceof ToolError ? 'tool_error' : 'internal_error');
          if (!(err instanceof ToolError)) logger.error(`MCP tool ${tool.name} failed: ${err?.name || 'Error'}`);
          const message = err instanceof ToolError ? err.message : 'Something went wrong. Please try again.';
          return res.json(ok(id, { isError: true, content: text(message) }));
        }
      }
      default:
        call.refuse('method_not_found');
        return res.json(fail(id, -32601, `Method not found: ${method.slice(0, 100)}`));
    }
  }, (err, req, res, next) => {
    // Body parse failures and oversize bodies on POST /mcp only. Other routes get the app's own error handler.
    if (err?.type === 'entity.too.large') return res.status(413).json(fail(null, -32600, 'Request body too large'));
    if (err?.type === 'entity.parse.failed') return res.status(400).json(fail(null, -32600, 'Invalid JSON-RPC request'));
    next(err);
  });

  return router;
}
