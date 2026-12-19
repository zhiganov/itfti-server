import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createApp } from '../src/index.js';
import { createApi } from '../src/rules/api.js';
import { SCOPE } from '../src/rules/config.js';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { createProjects } from '../src/projects.js';
import { createFunding } from '../src/funding.js';
import { createHandover } from '../src/handover.js';
import { createProjectFields } from '../src/project-fields.js';
import { createContributions } from '../src/contributions.js';
import { createGuilds } from '../src/guilds.js';
import { createNotifications } from '../src/notifications.js';
import { createPending } from '../src/confirm/pending.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, fakeStore, listen, MCP_HEADERS, stubLogger } from './helpers.js';

export const OWNER = did('a');
export const OTHER = did('b');
export const BASE = 'https://mcp.example.test';
export const KEY = '3mwcj3b6uak2f';
export const THEORY_KEY = '3mwcj3b6uak2g';
export const DRAFT = JSON.parse(readFileSync(new URL('./fixtures/project-draft-fictional.json', import.meta.url)));
export const uri = (collection, key, actor = OWNER) => `at://${actor}/${collection}/${key}`;

// A real CID encoding for fictional record bytes. No account data or network.
export function cid(record) {
  const bytes = Buffer.concat([Buffer.from([1, 0x71, 0x12, 0x20]), createHash('sha256').update(JSON.stringify(record)).digest()]);
  const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
  let bits = 0, value = 0, encoded = 'b';
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { bits -= 5; encoded += alphabet[(value >>> bits) & 31]; }
  }
  if (bits) encoded += alphabet[(value << (5 - bits)) & 31];
  return encoded;
}

export function projectWorld({ scope = SCOPE, now = 1000000, waitTimeoutMs = 20, publicBaseUrl = BASE, textPublishing = false } = {}) {
  const records = new Map(), writes = [], reads = [];
  const state = { scope, now, textPublishing, failTheory: false, invalidSwap: false, wrongSub: false, failReads: false };
  // Fictional handles, verified both ways like real ones.
  const handles = new Map([['maple-desk.example.test', OWNER], ['river-guild.example.test', OTHER]]);
  const store = fakeStore();
  const pending = createPending({ store, now: () => state.now });
  const seed = (collection, key, record, actor = OWNER) => {
    const entry = { uri: uri(collection, key, actor), cid: cid(record), value: structuredClone(record) };
    records.set(entry.uri, entry);
    return entry;
  };
  const json = (data, status = 200) => new Response(JSON.stringify(data), { status });
  const fetcher = async (input) => {
    const url = new URL(input);
    reads.push(url.href);
    await state.beforeRead?.(url);
    if (state.failReads) throw new Error('Mocked account outage');
    // The public index, as the vendored API reads it: tests fill state.index.
    if (url.hostname === 'mcp.itfti.org') {
      const index = state.index ?? {};
      if (url.pathname === '/api/projects') {
        if (index.failProjects) return json({ error: 'Unavailable' }, 503);
        return json({ projects: index.projects ?? [], cursor: null });
      }
      if (url.pathname === '/api/contributions') {
        if (index.failContributions) return json({ error: 'Unavailable' }, 503);
        return json({ contributions: index.contributions ?? [] });
      }
    }
    if (url.hostname === 'plc.directory') {
      const actor = decodeURIComponent(url.pathname.slice(1));
      const known = [...handles].filter(([, holder]) => holder === actor).map(([handle]) => `at://${handle}`);
      return json({ id: actor, alsoKnownAs: known, service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.test' }] });
    }
    if (url.pathname.endsWith('resolveHandle')) {
      const holder = handles.get(url.searchParams.get('handle'));
      return holder ? json({ did: holder }) : json({ error: 'InvalidRequest' }, 400);
    }
    if (url.pathname.endsWith('getProfile')) {
      const actor = url.searchParams.get('actor');
      // Tests may name accounts (state.profiles) or leave one unfindable (null).
      if (state.profiles && Object.hasOwn(state.profiles, actor)) {
        return state.profiles[actor] ? json({ did: actor, ...state.profiles[actor] }) : json({ error: 'InvalidRequest' }, 400);
      }
      return json({ did: url.searchParams.get('actor'), handle: 'maple-desk.example.test', displayName: 'Fictional Neighbours Network' });
    }
    const actor = url.searchParams.get('repo');
    const collection = url.searchParams.get('collection');
    if (url.pathname.endsWith('getRecord')) {
      const found = records.get(uri(collection, url.searchParams.get('rkey'), actor));
      return found ? json(found) : json({ error: 'RecordNotFound' }, 404);
    }
    if (url.pathname.endsWith('listRecords')) {
      const entries = [...records.values()].filter((r) => r.uri.startsWith(`at://${actor}/${collection}/`));
      const offset = Number(url.searchParams.get('cursor') ?? 0);
      const page = entries.slice(offset, offset + 2);
      return json({ records: page, ...(offset + 2 < entries.length ? { cursor: String(offset + 2) } : {}) });
    }
    throw new Error(`Unexpected mocked URL ${url.href}`);
  };
  const api = createApi(fetcher);
  const projects = createProjects({ api, now: () => '2026-12-04T12:00:00Z' });
  const funding = createFunding({ api, now: () => '2026-12-04T12:00:00Z' });
  const handover = createHandover({ api, now: () => '2026-12-04T12:00:00Z' });
  const projectFields = createProjectFields({ api, now: () => '2026-12-04T12:00:00Z' });
  const contributions = createContributions({ api, now: () => '2026-12-04T12:00:00Z' });
  const guilds = createGuilds({ api, now: () => Date.parse('2026-12-04T12:00:00Z') });
  const notifications = createNotifications({ api });
  const connections = new Map([
    ['owner', { did: OWNER, clientId: 'client-a', profileUpdateGrant: 'grant-a' }],
    ['other-client', { did: OWNER, clientId: 'client-b', profileUpdateGrant: 'grant-b' }],
    ['other-owner', { did: OTHER, clientId: 'client-a', profileUpdateGrant: 'grant-other' }],
  ]);
  const auth = {
    router: (req, res, next) => next(),
    verifyMcpToken: async (token) => connections.get(token) ?? null,
    canPublishText: (ctx) => state.textPublishing && !!ctx.profileUpdateGrant,
    getBrowserSession: (req) => req.get('x-browser-did') ? { did: req.get('x-browser-did') } : null,
    // client-b registered without a name.
    clientName: (clientId) => clientId === 'client-a' ? 'Fictional Agent' : '',
    async restoreSession(actor) {
      return {
        sub: state.wrongSub ? OTHER : actor,
        getTokenInfo: async () => {
          await state.beforeScope?.();
          return { scope: state.scope, sub: actor };
        },
        async fetchHandler(path, init) {
          const body = JSON.parse(init.body);
          writes.push({ path, body });
          await state.beforeWrite?.({ path, body });
          const address = uri(body.collection, body.rkey, body.repo);
          const old = records.get(address);
          if (state.invalidSwap || (body.swapRecord && body.swapRecord !== old?.cid)) return json({ error: 'InvalidSwap' }, 409);
          if (state.failTheory && body.collection === THEORY && path.endsWith('createRecord')) return json({ error: 'MockRefused' }, 400);
          if (path.endsWith('deleteRecord')) { records.delete(address); return json({}); }
          if (path.endsWith('createRecord') && old) return json({ error: 'RecordAlreadyExists' }, 400);
          const saved = seed(body.collection, body.rkey, body.record, body.repo);
          return json({ uri: saved.uri, cid: saved.cid });
        },
      };
    },
    signOut: async () => ({ remoteRevoked: true }),
  };
  const app = createApp({
    auth, projects, funding, handover, projectFields, contributions, guilds, notifications, pending, profileIndex: createProfileIndex({ suppressed: new Set() }),
    identity: { readProfile: async () => null }, publicBaseUrl, logger: stubLogger(),
    projectWaitTimeoutMs: waitTimeoutMs,
  });
  return { app, auth, pending, projects, funding, contributions, guilds, handles, records, writes, reads, state, store, seed };
}

export async function withProjectServer(world, fn) {
  const server = await listen({ listen: (port, ready) => world.app.listen(port, '127.0.0.1', ready) });
  try { return await fn(`http://127.0.0.1:${server.address().port}`); }
  finally { await new Promise((resolve) => server.close(resolve)); }
}

export async function call(base, name, args = {}, token = 'owner') {
  const response = await fetch(`${base}/mcp`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS, ...(token && { authorization: `Bearer ${token}` }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  return { status: response.status, body: await response.json() };
}
export const payload = (response) => JSON.parse(response.body.result.content[0].text);
export const post = (base, id, decision = 'confirm', note = '', actor = OWNER, origin = BASE) =>
  fetch(`${base}/confirm/${id}`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-browser-did': actor, origin },
    body: new URLSearchParams({ decision, note }),
  });
export const publishedProject = (extra = {}) => ({
  ...structuredClone(DRAFT.project), $type: PROJECT, createdAt: '2026-01-01T00:00:00Z', ...extra,
});
