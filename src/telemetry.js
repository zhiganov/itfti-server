// One OpenTelemetry span per MCP request, sent to Axiom for its MCP Servers dashboard.
//
// A span holds only what `span` below names: the method, the tool, the outcome, the timing, the
// kind of app and a code for the person that changes every day. Tool arguments, results, error
// messages, DIDs, handles, client ids and IP addresses are never passed to it. To send anything
// else, get the privacy page wording in itfti-website approved first.
//
// Without a token and a dataset nothing is collected.
import crypto from 'node:crypto';

const FLUSH_MS = 10_000;
const SEND_TIMEOUT_MS = 10_000;
const MAX_QUEUED = 2_000;

// Method names and user agents are caller-controlled, so only known ones are sent.
const METHODS = new Set(['initialize', 'ping', 'server/discover', 'tools/list', 'tools/call', 'prompts/list', 'resources/list']);
const APPS = [
  [/^claude-code\//i, 'claude-code'],
  [/^claude-user\b/i, 'claude'],
  [/^openai-mcp\b/i, 'chatgpt'],
  [/^opencode\//i, 'opencode'],
  [/^codex/i, 'codex'],
  [/^cursor\//i, 'cursor'],
];
const appOf = (userAgent) => APPS.find(([pattern]) => pattern.test(userAgent || ''))?.[1] || 'other';

const SERVER_KIND = 2;
const ERROR_STATUS = 2;
const attributes = (values) => Object.entries(values)
  .filter(([, value]) => value !== undefined)
  .map(([key, value]) => ({ key, value: { stringValue: value } }));
const nanos = (ms) => String(BigInt(Math.round(ms * 1000)) * 1000n);

const OFF = { start: () => ({ tool() {}, refuse() {}, fail() {}, end() {} }), async flush() {}, stop() {} };

export function createTelemetry({ token, dataset, url, fetch = globalThis.fetch, now = Date.now, logger = console } = {}) {
  if (!token || !dataset || !url) return OFF;
  let queue = [];
  let failing = false;
  let day;
  let salt;

  // Random and kept only in memory, so a code can't be worked back to a DID or matched to
  // another day's. A restart also starts new codes.
  function personCode(did, at) {
    const today = Math.floor(at / 86_400_000);
    if (today !== day) {
      day = today;
      salt = crypto.randomBytes(32);
    }
    return crypto.createHmac('sha256', salt).update(did).digest('hex').slice(0, 16);
  }

  async function flush() {
    if (!queue.length) return;
    const spans = queue;
    queue = [];
    try {
      const res = await fetch(url, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-axiom-dataset': dataset, 'content-type': 'application/json' },
        body: JSON.stringify({
          resourceSpans: [{
            resource: { attributes: attributes({ 'service.name': 'itfti-server' }) },
            scopeSpans: [{ scope: { name: 'itfti-server/mcp' }, spans }],
          }],
        }),
        signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
      });
      await res.body?.cancel();
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      failing = false;
    } catch (err) {
      // These spans are dropped. One line per outage, not one every ten seconds.
      if (!failing) logger.warn(`Telemetry could not be sent (${/^HTTP \d+$/.test(err?.message) ? err.message : err?.name || 'error'})`);
      failing = true;
    }
  }
  const timer = setInterval(flush, FLUSH_MS);
  timer.unref();

  function start({ method, did, userAgent }) {
    const at = now();
    const began = performance.now();
    const known = METHODS.has(method) ? method : 'other';
    let tool;
    let error;
    let failed = false;
    let ended = false;
    return {
      // Only for a tool this server has: an unknown name is the caller's text.
      tool(name) { tool = name; },
      // The caller asked for something this server can't serve. Not counted as a failure.
      refuse(type) { error = type; },
      fail(type) { error = type; failed = true; },
      end(finished = true) {
        if (ended) return;
        ended = true;
        if (!finished) { error = 'cancelled'; failed = false; }
        if (queue.length >= MAX_QUEUED) return;
        queue.push({
          traceId: crypto.randomBytes(16).toString('hex'),
          spanId: crypto.randomBytes(8).toString('hex'),
          name: tool ? `${known} ${tool}` : known,
          kind: SERVER_KIND,
          startTimeUnixNano: nanos(at),
          endTimeUnixNano: nanos(at + (performance.now() - began)),
          attributes: attributes({
            'mcp.method.name': known,
            'gen_ai.operation.name': known === 'tools/call' ? 'execute_tool' : undefined,
            'gen_ai.tool.name': tool,
            'error.type': error,
            // The two names the dashboard reads for its client and user counts.
            'mcp.client.name': appOf(userAgent),
            'enduser.id': personCode(did, at),
          }),
          status: failed ? { code: ERROR_STATUS } : {},
        });
      },
    };
  }

  return { start, flush, stop: () => clearInterval(timer) };
}
