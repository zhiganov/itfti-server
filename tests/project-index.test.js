import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createProjectIndex } from '../src/index/projectIndex.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { createBackfill } from '../src/index/backfill.js';
import { createCursorStore, createJetstream, createProjectEventHandler } from '../src/index/jetstream.js';
import { createApp } from '../src/index.js';
import { did, entry, fakeMcpAuth, fakeStore, listen, stubLogger, MCP_HEADERS, SIGNED_IN_MCP_HEADERS } from './helpers.js';

// Every account and project here is fictional.
const project = (name, { areas = [], summary = `${name} summary.`, createdAt = '2026-01-01T00:00:00Z', updatedAt, ...rest } = {}) => ({
  $type: 'org.itfti.project', name, summary, areas, createdAt, ...(updatedAt && { updatedAt }), ...rest,
});
const account = (letter, projects, { handle = `${letter}.example.test`, displayName = '' } = {}) => ({
  did: did(letter), handle, displayName,
  projects: projects.map((record, i) => ({ key: `3mwcj3b6uak2${i}`, record, cid: `cid-${letter}${i}` })),
});

function seeded(suppressed = new Set()) {
  const index = createProjectIndex({ store: fakeStore(), suppressed });
  index.upsert(account('a', [
    project('Tool Library', { areas: ['Repair'], updatedAt: '2026-03-01T00:00:00Z' }),
    project('Old Tool Library', { areas: ['Repair'], movedTo: `at://${did('a')}/org.itfti.project/3mwcj3b6uak20` }),
  ]));
  index.upsert(account('b', [project('Seed Swap', { areas: ['Food growing', 'repair'], createdAt: '2026-02-01T00:00:00Z' })], { displayName: 'Bea' }));
  return index;
}

test('the project index lists every project newest first, leaving out moved ones', () => {
  const index = seeded();
  const { projects, cursor } = index.search();
  assert.deepEqual(projects.map((p) => p.record.name), ['Tool Library', 'Seed Swap']);
  assert.equal(cursor, null);
  assert.deepEqual(Object.keys(projects[0]).sort(), ['cid', 'did', 'displayName', 'handle', 'key', 'record', 'uri']);
  assert.equal(projects[0].uri, `at://${did('a')}/org.itfti.project/3mwcj3b6uak20`);
  assert.equal(index.get(did('a'), '3mwcj3b6uak21'), null, 'a moved project is not served');
  assert.equal(index.get(did('a'), '3mwcj3b6uak20').record.name, 'Tool Library');
});

test('area matches the whole normalised tag; q matches name, summary, handle and display name', () => {
  const index = seeded();
  assert.deepEqual(index.search({ area: '  REPAIR ' }).projects.map((p) => p.record.name), ['Tool Library', 'Seed Swap']);
  assert.deepEqual(index.search({ area: 'food' }).projects, []);
  assert.deepEqual(index.search({ q: 'swap' }).projects.map((p) => p.record.name), ['Seed Swap']);
  assert.deepEqual(index.search({ q: 'bea' }).projects.map((p) => p.record.name), ['Seed Swap']);
  assert.deepEqual(index.search({ q: 'food grow' }).projects.map((p) => p.record.name), ['Seed Swap']);
  const first = index.search({ limit: 1 });
  assert.equal(first.projects.length, 1);
  assert.deepEqual(index.search({ limit: 1, cursor: first.cursor }).projects.map((p) => p.record.name), ['Seed Swap']);
});

test('suppression hides an account at once, and an empty project list removes it', () => {
  const suppressed = new Set();
  const index = seeded(suppressed);
  suppressed.add(did('b'));
  assert.deepEqual(index.search().projects.map((p) => p.did), [did('a')]);
  assert.deepEqual([...index.areaCounts()], [['repair', 1]]);
  assert.equal(index.upsert(account('b', [project('Seed Swap')])), false);
  assert.ok(!index.dids().includes(did('b')));
  assert.equal(index.upsert(account('a', [])), false);
  assert.deepEqual(index.dids(), []);
});

async function withServer(app, fn) {
  const server = await listen(app);
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('GET /api/projects serves the index with CORS open, and /api/areas counts projects too', async () => {
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  profileIndex.upsert(entry('c', { areas: ['Repair', 'Housing'] }));
  await withServer(createApp({ profileIndex, projectIndex: seeded() }), async (base) => {
    const res = await fetch(`${base}/api/projects?area=repair&limit=1`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.deepEqual(body.projects.map((p) => p.record.name), ['Tool Library']);
    const next = await (await fetch(`${base}/api/projects?area=repair&cursor=${body.cursor}`)).json();
    assert.deepEqual(next.projects.map((p) => p.record.name), ['Seed Swap']);
    const areas = await (await fetch(`${base}/api/areas`)).json();
    assert.deepEqual(areas.areas, [
      { area: 'repair', count: 3 }, { area: 'food growing', count: 1 }, { area: 'housing', count: 1 },
    ]);
  });
});

test('without a project index there is no /api/projects and /api/areas counts profiles only', async () => {
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  profileIndex.upsert(entry('c', { areas: ['Repair'] }));
  await withServer(createApp({ profileIndex }), async (base) => {
    assert.equal((await fetch(`${base}/api/projects`)).status, 404);
    assert.deepEqual((await (await fetch(`${base}/api/areas`)).json()).areas, [{ area: 'repair', count: 1 }]);
  });
});

class FakeSocket extends EventEmitter {
  static instances = [];
  constructor(url) {
    super();
    this.url = url;
    FakeSocket.instances.push(this);
  }
  ping() {}
  terminate() {}
  send(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
}
const noTimers = { setTimeout: () => ({ unref() {} }), clearTimeout() {} };
const settle = () => new Promise((r) => setImmediate(r));

test('Jetstream adds a missing collection to the stream URL and routes project commits with any key', async () => {
  FakeSocket.instances = [];
  const profileEvents = [];
  const projectEvents = [];
  createJetstream({
    url: 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile',
    cursorStore: createCursorStore(fakeStore()),
    routes: [
      { collection: 'org.itfti.profile', rkey: 'self', onEvent: async (e) => { profileEvents.push(e); } },
      { collection: 'org.itfti.project', onEvent: async (e) => { projectEvents.push(e); } },
    ],
    WebSocketImpl: FakeSocket,
    timers: noTimers,
    logger: stubLogger(),
  }).start();
  const ws = FakeSocket.instances[0];
  assert.equal(ws.url, 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile&wantedCollections=org.itfti.project');
  ws.send({ kind: 'commit', did: did('a'), time_us: 1, commit: { collection: 'org.itfti.project', rkey: '3mwcj3b6uak20', operation: 'delete' } });
  ws.send({ kind: 'commit', did: did('a'), time_us: 2, commit: { collection: 'org.itfti.profile', rkey: 'self', operation: 'update' } });
  ws.send({ kind: 'commit', did: did('a'), time_us: 3, commit: { collection: 'org.itfti.profile', rkey: 'other', operation: 'update' } });
  await settle();
  await settle();
  assert.deepEqual(projectEvents, [{ did: did('a'), operation: 'delete', rkey: '3mwcj3b6uak20', time_us: 1 }]);
  assert.deepEqual(profileEvents.map((e) => e.time_us), [2]);
});

test('a project event re-reads the account, even for a delete, and a failed read keeps the entry', async () => {
  const index = seeded();
  let answer = account('a', [project('Tool Library v2')]);
  const reads = [];
  const logger = stubLogger();
  const handle = createProjectEventHandler({
    projectIndex: index, logger, suppressed: new Set([did('z')]),
    readProjects: async (d) => {
      reads.push(d);
      if (answer instanceof Error) throw answer;
      return answer;
    },
  });
  await handle({ did: did('a'), operation: 'delete' });
  assert.equal(index.get(did('a'), '3mwcj3b6uak20').record.name, 'Tool Library v2');
  answer = new Error('pds down');
  await handle({ did: did('a'), operation: 'update' });
  assert.equal(index.get(did('a'), '3mwcj3b6uak20').record.name, 'Tool Library v2');
  assert.match(logger.logs.error[0], /Could not read the projects/);
  answer = null;
  await handle({ did: did('a'), operation: 'delete' });
  assert.ok(!index.dids().includes(did('a')));
  await handle({ did: did('z'), operation: 'create' });
  assert.deepEqual(reads, [did('a'), did('a'), did('a')], 'a suppressed account is never read');
});

test('the project backfill lists accounts by the project collection and drops accounts with none left', async () => {
  const index = seeded();
  const urls = [];
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async (d) => (d === did('c') ? account('c', [project('Bike Kitchen')]) : d === did('b') ? null : account('a', [project('Tool Library')])),
    relayUrl: 'https://relay.example.test',
    collection: 'org.itfti.project',
    label: 'project',
    fetcher: async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ repos: [{ did: did('a') }, { did: did('c') }] }), { headers: { 'content-type': 'application/json' } });
    },
    logger: stubLogger(),
  });
  await backfill.run();
  assert.equal(new URL(urls[0]).searchParams.get('collection'), 'org.itfti.project');
  assert.deepEqual(index.dids().sort(), [did('a'), did('c')]);
  assert.deepEqual(index.search().projects.map((p) => p.record.name).sort(), ['Bike Kitchen', 'Tool Library']);
});

const rpc = (base, body) => fetch(`${base}/mcp`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', ...SIGNED_IN_MCP_HEADERS },
  body: JSON.stringify(body),
}).then((r) => r.json());
const call = (base, name, args) => rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
const payload = (j) => JSON.parse(j.result.content[0].text);

function mcpWorld({ suppressed = new Set(), projectIndex = seeded(suppressed), accountHandle = 'a.example.test' } = {}) {
  const theory = (title, createdAt) => ({ $type: 'org.itfti.theoryOfChange', title, createdAt, view: 'stated', nodes: [], links: [] });
  const projects = {
    async readPublic(d, key) {
      if (d !== did('a')) return null;
      if (key === 'moved') return { uri: `at://${d}/org.itfti.project/moved`, record: project('Old', { movedTo: `at://${d}/org.itfti.project/3mwcj3b6uak20` }), theories: [] };
      return {
        uri: `at://${d}/org.itfti.project/${key}`, cid: 'cid-a0', record: project('Tool Library'),
        theories: [
          { uri: `at://${d}/org.itfti.theoryOfChange/t2`, cid: 'cid-t2', key: 't2', record: theory('Newer', '2026-03-01T00:00:00Z') },
          { uri: `at://${d}/org.itfti.theoryOfChange/t1`, cid: 'cid-t1', key: 't1', record: theory('Older', '2026-01-01T00:00:00Z') },
        ],
      };
    },
    account: async (d) => ({ did: d, handle: accountHandle ?? d }),
    theoryText: (record) => `text of ${record.title}`,
  };
  const identity = {
    async resolveActor(actor) {
      if (actor === 'a.example.test' || actor === did('a')) return did('a');
      if (actor === did('z')) return did('z');
      throw new Error('not found');
    },
  };
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed });
  return createApp({ identity, profileIndex, projectIndex, projects, suppressed, auth: fakeMcpAuth(), publicBaseUrl: 'https://mcp.example.test' });
}

test('the MCP lists project_get and project_search as read tools, and only to a signed-in caller', async () => {
  await withServer(mcpWorld(), async (base) => {
    const { result } = await rpc(base, { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const names = result.tools.map((t) => t.name);
    assert.deepEqual(names.slice(0, 4), ['profile_get', 'profile_search', 'project_get', 'project_search']);
    for (const t of result.tools.slice(0, 4)) {
      assert.equal(t.annotations.readOnlyHint, true);
      assert.deepEqual(t.securitySchemes, [{ type: 'oauth2', scopes: ['atproto'] }]);
    }
    const anonymous = await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'project_search', arguments: {} } }),
    });
    assert.equal(anonymous.status, 401);
  });
});

test('project_search returns index entries with app links, area filter included', async () => {
  await withServer(mcpWorld(), async (base) => {
    const found = payload(await call(base, 'project_search', { area: 'Food growing' }));
    assert.deepEqual(found.projects.map((p) => p.name), ['Seed Swap']);
    // The index holds the handle, so the link uses it (itfti-website#163).
    assert.equal(found.projects[0].url, 'https://app.itfti.org/project/b.example.test/3mwcj3b6uak20');
    assert.equal(found.projects[0].unclaimed, false);
    assert.equal(found.projects[0].status, null);
  });
});

test('project links fall back to the DID when no handle is known', async () => {
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  projectIndex.upsert(account('b', [project('Seed Swap', { areas: ['Food growing'] })], { handle: 'handle.invalid' }));
  await withServer(mcpWorld({ projectIndex, accountHandle: null }), async (base) => {
    const found = payload(await call(base, 'project_search', { area: 'Food growing' }));
    assert.equal(found.projects[0].url, `https://app.itfti.org/project/${encodeURIComponent(did('b'))}/3mwcj3b6uak20`);
    const got = payload(await call(base, 'project_get', { uri: `at://${did('a')}/org.itfti.project/3mwcj3b6uak20` }));
    assert.equal(got.url, `https://app.itfti.org/project/${encodeURIComponent(did('a'))}/3mwcj3b6uak20`);
  });
});

test('project_get reads the project with its newest theory and earlier versions', async () => {
  await withServer(mcpWorld({ suppressed: new Set([did('z')]) }), async (base) => {
    const got = payload(await call(base, 'project_get', { uri: 'at://a.example.test/org.itfti.project/3mwcj3b6uak20' }));
    assert.equal(got.uri, `at://${did('a')}/org.itfti.project/3mwcj3b6uak20`);
    assert.equal(got.project.name, 'Tool Library');
    assert.equal(got.account.handle, 'a.example.test');
    assert.equal(got.url, 'https://app.itfti.org/project/a.example.test/3mwcj3b6uak20');
    assert.equal(got.theoryOfChange.record.title, 'Newer');
    assert.equal(got.theoryOfChange.text, 'text of Newer');
    assert.deepEqual(got.earlierVersions, [{ uri: `at://${did('a')}/org.itfti.theoryOfChange/t1`, title: 'Older', createdAt: '2026-01-01T00:00:00Z' }]);
    const moved = payload(await call(base, 'project_get', { uri: `at://${did('a')}/org.itfti.project/moved` }));
    assert.deepEqual(Object.keys(moved).sort(), ['movedTo', 'uri']);
    const hidden = await call(base, 'project_get', { uri: `at://${did('z')}/org.itfti.project/3mwcj3b6uak20` });
    assert.match(hidden.result.content[0].text, /No published ItF project/);
    const bad = await call(base, 'project_get', { uri: 'https://example.test/not-a-project' });
    assert.equal(bad.result.isError, true);
  });
});

test('filters find pages offered to an account, pages started from a page, and projects naming an account', () => {
  const index = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  const oldUri = `at://${did('a')}/org.itfti.project/3mwcj3b6uak20`;
  index.upsert(account('a', [project('Offered page', { offeredTo: did('b'), contributors: [did('c')] })]));
  index.upsert(account('b', [
    project('Started from it', { movedFrom: oldUri }),
    project('Unrelated', { contributors: [did('d')] }),
  ]));
  const names = (query) => index.search(query).projects.map((p) => p.record.name);
  assert.deepEqual(names({ offeredTo: did('b') }), ['Offered page']);
  assert.deepEqual(names({ movedFrom: oldUri }), ['Started from it']);
  assert.deepEqual(names({ contributor: did('c') }), ['Offered page']);
  assert.deepEqual(names({ contributor: did('c'), q: 'nothing like it' }), []);
  // Projects listing a reconstruction from an account, by the theory's repo.
  index.upsert(account('c', [project('Lists a reconstruction', {
    readings: [{ uri: `at://${did('d')}/org.itfti.theoryOfChange/3mwcj3b6uak2a`, cid: 'bafy' }],
  })]));
  assert.deepEqual(names({ readingsBy: did('d') }), ['Lists a reconstruction']);
  assert.deepEqual(names({ readingsBy: did('a') }), []);
  assert.deepEqual(names({ readingsBy: 'd.example.test' }), []);
  // Values that aren't a DID or a project URI match nothing, rather than everything.
  assert.deepEqual(names({ offeredTo: 'b.example.test' }), []);
  assert.deepEqual(names({ movedFrom: 'https://app.itfti.org/project/x' }), []);
  // A moved page is never listed, so it can't be offered or found again.
  index.upsert(account('a', [project('Offered page', { offeredTo: did('b'), movedTo: `at://${did('b')}/org.itfti.project/3mwcj3b6uak20` })]));
  assert.deepEqual(names({ offeredTo: did('b') }), []);
});

test('the projects API passes the filters through', async () => {
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  projectIndex.upsert(account('a', [project('Offered page', { offeredTo: did('b') })]));
  projectIndex.upsert(account('b', [project('Other page')]));
  const app = createApp({ profileIndex: createProfileIndex({ suppressed: new Set() }), projectIndex, logger: stubLogger() });
  const server = await listen(app);
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const found = await (await fetch(`${base}/api/projects?offeredTo=${encodeURIComponent(did('b'))}`)).json();
    assert.deepEqual(found.projects.map((p) => p.record.name), ['Offered page']);
    const listed = await (await fetch(`${base}/api/projects?readingsBy=${encodeURIComponent(did('a'))}`)).json();
    assert.deepEqual(listed.projects, []);
    const none = await (await fetch(`${base}/api/projects?contributor=not-a-did`)).json();
    assert.deepEqual(none.projects, []);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
