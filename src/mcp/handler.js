// Ported from Citizen-Infra/avails server/src/mcp/handler.js (AGPL-3.0).
// Dropped: the shared service credential and every Avails tool. Auth comes from
// auth.verifyMcpToken; the tools come from ./tools.js.
import express, { Router } from 'express';
import { bearerFrom } from '../auth/index.js';
import { ToolError, buildReadTools, validateArgs } from './tools.js';

const PROTOCOL_VERSION = '2025-03-26';
const SERVER_NAME = 'itfti';
const BODY_LIMIT = '64kb';

const ok = (id, result) => ({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
const text = (value) => [{ type: 'text', text: value }];

const publicTool = ({ name, description, inputSchema, annotations }) => ({ name, description, inputSchema, annotations });

export function createMcpRouter({ auth, identity, profileIndex, publicBaseUrl, logger = console, tools, suppressed } = {}) {
  const registry = tools || buildReadTools({ identity, profileIndex, suppressed });
  const byName = new Map(registry.map((t) => [t.name, t]));
  const router = Router();

  // A bad or absent token is an unauthenticated caller, never an error here.
  // Only a tool that requires auth turns that into a 401.
  async function authContext(req) {
    const token = bearerFrom(req);
    if (!token || !auth?.verifyMcpToken) return { did: null };
    try {
      const verified = await auth.verifyMcpToken(token);
      return verified?.did ? { did: verified.did, clientId: verified.clientId } : { did: null };
    } catch {
      return { did: null };
    }
  }

  router.get('/mcp', (req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ error: 'This MCP endpoint does not offer an SSE stream. Use POST for JSON-RPC.' });
  });
  router.delete('/mcp', (req, res) => {
    res.set('Allow', 'POST');
    res.status(405).json({ error: 'This MCP endpoint is stateless. There is no session to end.' });
  });

  router.post('/mcp', express.json({ limit: BODY_LIMIT }), async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
      return res.json(fail(body?.id ?? null, -32600, 'Invalid JSON-RPC request'));
    }
    const { id, method, params } = body;
    const ctx = await authContext(req);
    const toolName = method === 'tools/call' && typeof params?.name === 'string' ? params.name : null;
    logger.info(`MCP ${method}${toolName ? ` ${toolName}` : ''} (${ctx.did ? `authenticated as ${ctx.did}` : 'unauthenticated'})`);

    switch (method) {
      case 'initialize':
        return res.json(ok(id, { protocolVersion: PROTOCOL_VERSION, capabilities: { tools: {} }, serverInfo: { name: SERVER_NAME, version: '1.0.0' } }));
      case 'notifications/initialized':
        return res.sendStatus(202);
      case 'prompts/list':
        return res.json(ok(id, { prompts: [] }));
      case 'resources/list':
        return res.json(ok(id, { resources: [] }));
      case 'tools/list':
        return res.json(ok(id, { tools: registry.map(publicTool) }));
      case 'tools/call': {
        const tool = byName.get(toolName);
        if (!tool) return res.json(fail(id, -32602, `Unknown tool: ${String(params?.name).slice(0, 100)}`));
        if (tool.requiresAuth && !ctx.did) {
          res.set('WWW-Authenticate', `Bearer resource_metadata="${publicBaseUrl}/.well-known/oauth-protected-resource"`);
          return res.status(401).json(fail(id, -32001, 'Authentication required'));
        }
        const args = params?.arguments ?? {};
        const invalid = validateArgs(tool.inputSchema, args);
        if (invalid) return res.json(ok(id, { isError: true, content: text(invalid) }));
        try {
          const result = await tool.handler(args, ctx);
          return res.json(ok(id, { content: text(typeof result === 'string' ? result : JSON.stringify(result)) }));
        } catch (err) {
          if (!(err instanceof ToolError)) logger.error(`MCP tool ${tool.name} failed: ${err?.name || 'Error'}`);
          const message = err instanceof ToolError ? err.message : 'Something went wrong. Please try again.';
          return res.json(ok(id, { isError: true, content: text(message) }));
        }
      }
      default:
        return res.json(fail(id, -32601, `Method not found: ${method.slice(0, 100)}`));
    }
  });

  // Body parse failures and oversize bodies.
  router.use('/mcp', (err, req, res, next) => {
    if (err?.type === 'entity.too.large') return res.status(413).json(fail(null, -32600, 'Request body too large'));
    if (err?.type === 'entity.parse.failed') return res.status(400).json(fail(null, -32600, 'Invalid JSON-RPC request'));
    next(err);
  });

  return router;
}
