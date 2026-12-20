import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { contributionPage, createContributionIndex, MAX_HOLDER_CONTRIBUTIONS, MAX_PAGE_CONTRIBUTIONS, MAX_RESPONSE_BYTES } from '../src/index/contributionIndex.js';
import { createProjectIndex } from '../src/index/projectIndex.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { createBackfill } from '../src/index/backfill.js';
import { createContributionRoutes, createCursorStore, createJetstream } from '../src/index/jetstream.js';
import { createIdentity } from '../src/atproto/identity.js';
import { createStore } from '../src/store.js';
import { createApp } from '../src/index.js';
import { did, fakeStore, listen, stubLogger } from './helpers.js';

// Every account, project and contribution here is fictional.
const key = (n) => `3mwcj3b6uak2${'234567abcd'[n]}`;
const pageUri = (letter = 'h', k = key(0)) => `at://${did(letter)}/org.itfti.project/${k}`;
const part = (over = {}, project = { name: 'Tool Library', uri: pageUri() }) => ({
  $type: 'org.itfti.contribution', project, role: 'Fixed the lending desk', kind: 'care', status: 'done',
  createdAt: '2026-03-01T00:00:00.000Z', ...over,
});
const account = (letter, records) => ({
  did: did(letter), handle: `${letter}.example.test`, displayName: `Person ${letter}`,
  entries: records.map((record, i) => ({ key: key(i + 1), record, cid: null })),
});
const page = (over = {}) => ({ $type: 'org.itfti.project', name: 'Tool Library', createdAt: '2026-01-01T00:00:00.000Z', ...over });

function setup({ suppressed = new Set(), hidden = () => false, projects = { [key(0)]: page() } } = {}) {
  const store = fakeStore();
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed });
  projectIndex.upsert({
    did: did('h'), handle: 'h.example.test',
    projects: Object.entries(projects).map(([k, record]) => ({ key: k, record, cid: null })),
  });
  const contributionIndex = createContributionIndex({ store, projectIndex, suppressed, isHidden: hidden });
  return { store, projectIndex, contributionIndex };
}

const listed = (contributionIndex, holder = did('h')) => contributionIndex.forHolder(holder).contributions;

test('a contribution names a project page only by an org.itfti.project URI with a DID authority', () => {
  assert.deepEqual(contributionPage(part()), { uri: pageUri(), did: did('h'), key: key(0) });
  for (const project of [
    { name: 'No page' }, { name: 'Handle', uri: `at://h.example.test/org.itfti.project/${key(0)}` },
    { name: 'Funding', uri: `at://${did('h')}/org.itfti.funding/${key(0)}` }, { name: 'Web', uri: 'https://example.test/' },
  ]) assert.equal(contributionPage(part({}, project)), null, project.name);
  assert.equal(contributionPage(part({ project: undefined })), null);
});

test('a contribution is indexed by its page and holder, replaced on update and dropped on delete', () => {
  const { store, contributionIndex } = setup();
  assert.equal(contributionIndex.upsert(account('a', [part()])), true);
  assert.ok(store.dirty.includes('contributions'));
  assert.deepEqual(listed(contributionIndex), [{
    did: did('a'), handle: 'a.example.test', displayName: 'Person a',
    uri: `at://${did('a')}/org.itfti.contribution/${key(1)}`, cid: null, record: part(),
  }]);
  assert.equal(contributionIndex.byProject(pageUri()).length, 1);
  contributionIndex.upsert(account('a', [part({ role: 'Ran the repair cafe' })]));
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['Ran the repair cafe']);
  contributionIndex.upsert(account('a', [part({}, { name: 'Elsewhere', uri: pageUri('q') })]));
  assert.deepEqual(listed(contributionIndex), [], 'a part moved to another holder leaves this one');
  assert.equal(contributionIndex.byProject(pageUri('q')).length, 1);
  assert.equal(contributionIndex.remove(did('a')), true);
  assert.deepEqual(contributionIndex.byProject(pageUri('q')), []);
  assert.equal(contributionIndex.upsert(account('a', [])), false, 'no records means removal');
  assert.equal(contributionIndex.upsert(account('a', [part({}, { name: 'No page' })])), false, 'nor records that name no page');
  assert.ok(!contributionIndex.dids().includes(did('a')));
});

test('invalid records are skipped', () => {
  const { contributionIndex } = setup();
  contributionIndex.upsert(account('a', [
    part({ role: 'x'.repeat(200) }),
    { ...part(), $type: 'org.itfti.funding' },
    part({ createdAt: 'yesterday' }),
    part({ kind: undefined }),
    part({ role: 'Valid' }),
  ]));
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['Valid']);
  assert.equal(contributionIndex.upsert(account('b', [part({ status: undefined })])), false);
  assert.ok(!contributionIndex.dids().includes(did('b')));
});

test('the holder sees people the page does not name, not itself, named people, hidden or suppressed ones', () => {
  const suppressed = new Set();
  const hiddenPairs = new Set([`${pageUri()} ${did('d')}`]);
  const { contributionIndex } = setup({
    suppressed,
    hidden: (uri, who) => hiddenPairs.has(`${uri} ${who}`),
    projects: { [key(0)]: page({ contributors: [did('b')] }) },
  });
  for (const letter of ['a', 'b', 'c', 'd', 'h']) contributionIndex.upsert(account(letter, [part({ role: `Part by ${letter}` })]));
  suppressed.add(did('c'));
  assert.deepEqual(listed(contributionIndex).map((c) => c.did), [did('a')]);
  assert.equal(contributionIndex.upsert(account('c', [part()])), false, 'a suppressed account is never stored');
  suppressed.add(did('h'));
  assert.deepEqual(contributionIndex.forHolder(did('h')), { contributions: [] }, 'a suppressed holder sees nothing');
});

test('only pages the project index lists count: not deleted, moved or other holders\u2019 pages', () => {
  const { contributionIndex, projectIndex } = setup({
    projects: { [key(0)]: page(), [key(5)]: page({ name: 'Old page', movedTo: pageUri('n') }) },
  });
  contributionIndex.upsert(account('a', [
    part({ role: 'On the page' }),
    part({ role: 'On a moved page' }, { name: 'Old page', uri: pageUri('h', key(5)) }),
    part({ role: 'On a deleted page' }, { name: 'Gone', uri: pageUri('h', key(6)) }),
  ]));
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['On the page']);
  assert.deepEqual(contributionIndex.forHolder(did('q')), { contributions: [] });
  projectIndex.remove(did('h'));
  assert.deepEqual(listed(contributionIndex), []);
});

test('one record per person and page, newest first by updatedAt or createdAt, capped', () => {
  const { contributionIndex } = setup({ projects: { [key(0)]: page(), [key(5)]: page({ name: 'Second' }) } });
  contributionIndex.upsert(account('a', [
    part({ role: 'a older', createdAt: '2026-01-01T00:00:00.000Z' }),
    part({ role: 'a edited', createdAt: '2026-01-02T00:00:00.000Z', updatedAt: '2026-08-01T00:00:00.000Z' }),
    part({ role: 'a second page', createdAt: '2026-02-01T00:00:00.000Z' }, { name: 'Second', uri: pageUri('h', key(5)) }),
  ]));
  contributionIndex.upsert(account('b', [part({ role: 'b', createdAt: '2026-05-01T00:00:00.000Z' })]));
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['a edited', 'b', 'a second page']);

  // One page lists its newest people only, so it can't crowd out other pages.
  const { contributionIndex: many } = setup();
  const sybil = (i) => `did:plc:x${String(i).padStart(3, '0')}${'z'.repeat(20)}`;
  for (let i = 0; i < MAX_PAGE_CONTRIBUTIONS + 5; i++) {
    many.upsert({ ...account('a', [part({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })]), did: sybil(i) });
  }
  const capped = listed(many);
  assert.equal(capped.length, MAX_PAGE_CONTRIBUTIONS);
  assert.equal(capped[0].record.createdAt, new Date(Date.UTC(2026, 0, 1, 0, MAX_PAGE_CONTRIBUTIONS + 4)).toISOString());

  // Across pages, the holder's list is capped too.
  const pages = Object.fromEntries(Array.from({ length: 5 }, (_, n) => [key(n), page({ name: `Page ${n}` })]));
  const { contributionIndex: wide } = setup({ projects: pages });
  for (let i = 0; i < MAX_PAGE_CONTRIBUTIONS; i++) {
    wide.upsert({ ...account('a', Object.keys(pages).map((k) => part({ createdAt: '2026-01-01T00:00:00.000Z' }, { name: 'Page', uri: pageUri('h', k) }))), did: sybil(i) });
  }
  assert.equal(listed(wide).length, MAX_HOLDER_CONTRIBUTIONS);
});

test('unknown fields are neither kept nor served, and the answer stays small (#103)', () => {
  const { contributionIndex } = setup();
  contributionIndex.upsert(account('a', [{ ...part({ role: 'Honest' }), padding: 'x'.repeat(400_000) }]));
  const [entry] = listed(contributionIndex);
  assert.ok(!('padding' in entry.record));
  assert.deepEqual(Object.keys(entry.record).sort(), Object.keys(part()).filter((k) => k !== 'padding').concat('$type').filter((k, i, all) => all.indexOf(k) === i).sort());
  assert.ok(JSON.stringify(entry).length < 2000);

  // Many lexicon-valid, maximum-size records still fit under the bound.
  const pages = Object.fromEntries(Array.from({ length: 5 }, (_, n) => [key(n), page({ name: `Page ${n}` })]));
  const { contributionIndex: big } = setup({ projects: pages });
  const long = (n) => 'é'.repeat(n);
  for (let i = 0; i < MAX_PAGE_CONTRIBUTIONS; i++) {
    big.upsert({ ...account('a', Object.keys(pages).map((k) => part({ role: long(120), summary: long(300) }, { name: long(120), uri: pageUri('h', k) }))), did: `did:plc:y${String(i).padStart(3, '0')}${'z'.repeat(20)}` });
  }
  const answer = big.forHolder(did('h'));
  assert.ok(answer.contributions.length > 0);
  assert.ok(Buffer.byteLength(JSON.stringify(answer)) <= MAX_RESPONSE_BYTES + 100);
});

test('a date in the future can\'t keep a record first (#103)', async () => {
  const { contributionIndex } = setup();
  const future = account('a', [part({ role: 'From the future', createdAt: '9999-01-01T00:00:00.000Z' })]);
  contributionIndex.upsert(future);
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  // An honest record made after the index first saw the future-dated one.
  contributionIndex.upsert(account('b', [part({ role: 'Honest', createdAt: new Date().toISOString() })]));
  // Re-reading the same version doesn't make it newer.
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  contributionIndex.upsert(future);
  const found = listed(contributionIndex);
  assert.deepEqual(found.map((c) => c.record.role), ['Honest', 'From the future']);
  assert.ok(found.every((c) => !('seenAt' in c)), 'the index time is not served');
});

test('a holder that is not a DID gets null', () => {
  const { contributionIndex } = setup();
  for (const bad of ['', 'h.example.test', 'did:', 'at://did:plc:x', undefined]) assert.equal(contributionIndex.forHolder(bad), null, String(bad));
});

test('the index is saved and restored with the other stores', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'contributions-'));
  try {
    const { projectIndex } = setup();
    const first = createStore({ dir, logger: stubLogger() });
    createContributionIndex({ store: first, projectIndex, suppressed: new Set() }).upsert(account('a', [part({ role: 'Saved' })]));
    assert.equal(await first.saveNow(), true);
    const second = createStore({ dir, logger: stubLogger() });
    const restored = createContributionIndex({ store: second, projectIndex, suppressed: new Set() });
    assert.deepEqual(listed(restored), [], 'empty before the store loads');
    await second.load();
    assert.deepEqual(listed(restored).map((c) => [c.did, c.record.role]), [[did('a'), 'Saved']]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/contributions answers with CORS open, 400 on a bad holder and an empty list when none match', async () => {
  const { contributionIndex, projectIndex } = setup({ projects: { [key(0)]: page({ contributors: [did('b')] }) } });
  contributionIndex.upsert(account('a', [part()]));
  contributionIndex.upsert(account('b', [part()]));
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const server = await listen(createApp({ profileIndex, projectIndex, contributionIndex }));
  const base = `http://127.0.0.1:${server.address().port}/api/contributions`;
  try {
    const res = await fetch(`${base}?holder=${encodeURIComponent(did('h'))}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual(await res.json(), { contributions: [{
      did: did('a'), handle: 'a.example.test', displayName: 'Person a',
      uri: `at://${did('a')}/org.itfti.contribution/${key(1)}`, cid: null, record: part(),
    }] });
    assert.deepEqual(await (await fetch(`${base}?holder=${encodeURIComponent(did('q'))}`)).json(), { contributions: [] });
    for (const query of ['', '?holder=', '?holder=h.example.test', `?holder=${did('h')}&holder=${did('h')}`, `?holder=did:plc:${'a'.repeat(4000)}`]) {
      const bad = await fetch(`${base}${query}`);
      assert.equal(bad.status, 400, query);
      assert.equal(bad.headers.get('access-control-allow-origin'), '*');
      assert.ok((await bad.json()).error);
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
  const without = await listen(createApp({ profileIndex }));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${without.address().port}/api/contributions?holder=${did('h')}`)).status, 404);
  } finally {
    await new Promise((resolve) => without.close(resolve));
  }
});

class FakeSocket extends EventEmitter {
  static instances = [];
  constructor(url) { super(); this.url = url; FakeSocket.instances.push(this); }
  ping() {}
  terminate() {}
  send(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
}

test('Jetstream follows contribution records, and each event re-reads the account', async () => {
  FakeSocket.instances = [];
  const { contributionIndex } = setup();
  const reads = [];
  let current = account('a', [part({ role: 'First' })]);
  const routes = createContributionRoutes({
    contributionIndex, suppressed: new Set(), logger: stubLogger(),
    readContributions: async (d) => { reads.push(d); return current; },
  });
  const js = createJetstream({
    url: 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile',
    cursorStore: createCursorStore(fakeStore()), routes, WebSocketImpl: FakeSocket,
    timers: { setTimeout: () => ({}), clearTimeout() {} }, logger: stubLogger(),
  });
  js.start();
  const ws = FakeSocket.instances[0];
  assert.ok(new URL(ws.url).searchParams.getAll('wantedCollections').includes('org.itfti.contribution'));
  const commit = (operation, time_us) => ({ did: did('a'), time_us, kind: 'commit', commit: { collection: 'org.itfti.contribution', rkey: key(1), operation } });
  const settle = () => new Promise((r) => setImmediate(r));

  ws.send(commit('create', 1));
  await settle();
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['First']);

  current = account('a', [part({ role: 'Edited' })]);
  ws.send(commit('update', 2));
  await settle();
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['Edited']);

  current = null;
  ws.send(commit('delete', 3));
  await settle();
  assert.deepEqual(listed(contributionIndex), [], 'deleting the record removes it');
  assert.ok(!contributionIndex.dids().includes(did('a')));
  assert.deepEqual(reads, [did('a'), did('a'), did('a')]);
  js.stop();
});

test('the re-check lists accounts by the contribution collection and removes deleted records', async () => {
  const { contributionIndex } = setup();
  const urls = [];
  let current = account('a', [part({ role: 'Backfilled' })]);
  const backfill = createBackfill({
    profileIndex: contributionIndex, relayUrl: 'https://relay.example.test', collection: 'org.itfti.contribution', label: 'contribution record',
    readProfile: async () => current,
    fetcher: async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ repos: [{ did: did('a') }] }), { headers: { 'content-type': 'application/json' } }); },
    suppressed: new Set(), logger: stubLogger(),
  });
  await backfill.run();
  assert.equal(new URL(urls[0]).searchParams.get('collection'), 'org.itfti.contribution');
  assert.deepEqual(listed(contributionIndex).map((c) => c.record.role), ['Backfilled']);
  current = null;
  await backfill.run();
  assert.deepEqual(listed(contributionIndex), []);
});

// A fetcher that answers like plc.directory, a PDS and the Bluesky appview.
const CID = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
function contributionFetcher(records) {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const A = did('a');
  return async (url) => {
    const u = new URL(url);
    if (u.host === 'plc.directory') {
      return json(200, { id: A, alsoKnownAs: ['at://a.example.test'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.test' }] });
    }
    if (u.pathname.endsWith('com.atproto.repo.listRecords')) {
      return json(200, { records: records.map((value, i) => ({ uri: `at://${A}/org.itfti.contribution/${key(i + 1)}`, cid: CID, value })) });
    }
    if (u.pathname.endsWith('app.bsky.actor.getProfile')) return json(200, { did: A, handle: 'a.example.test', displayName: 'Person a' });
    return json(404, {});
  };
}

test('readContributions takes the account\u2019s valid contribution records, or null when it has none', async () => {
  const lookupAddress = async () => [{ address: '93.184.216.34', family: 4 }];
  const read = (records) => createIdentity({ lookup: lookupAddress, fetcher: contributionFetcher(records) }).readContributions(did('a'));
  const found = await read([part({ role: 'Valid' }), part({ createdAt: 'bad' })]);
  assert.equal(found.handle, 'a.example.test');
  assert.equal(found.displayName, 'Person a');
  assert.deepEqual(found.entries.map((e) => [e.key, e.record.role, e.cid]), [[key(1), 'Valid', CID]]);
  assert.equal(await read([]), null);
});

test('by default, a contributor that moderation hides from a page is left out', async () => {
  const { hiddenContributors } = await import('../src/rules/moderation.js');
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  projectIndex.upsert({ did: did('h'), handle: 'h.example.test', projects: [{ key: key(0), record: page(), cid: null }] });
  const contributionIndex = createContributionIndex({ store: fakeStore(), projectIndex, suppressed: new Set() });
  contributionIndex.upsert(account('a', [part()]));
  contributionIndex.upsert(account('b', [part()]));
  hiddenContributors.set(pageUri(), new Set([did('b')]));
  try {
    assert.deepEqual(listed(contributionIndex).map((c) => c.did), [did('a')]);
  } finally {
    hiddenContributors.delete(pageUri());
  }
});
