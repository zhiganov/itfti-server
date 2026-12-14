import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSupportsIndex, MAX_SUPPORTERS, projectPageRef } from '../src/index/supportsIndex.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { createBackfill } from '../src/index/backfill.js';
import { createCursorStore, createGuildRoutes, createJetstream } from '../src/index/jetstream.js';
import { createIdentity } from '../src/atproto/identity.js';
import { createStore } from '../src/store.js';
import { createApp } from '../src/index.js';
import { did, fakeStore, listen, stubLogger } from './helpers.js';

// Every account, guild and project here is fictional.
const NOW = Date.parse('2026-12-01T00:00:00Z');
const key = (n) => `3mwcj3b6uak2${'234567abcd'[n]}`;
const pageUri = (letter = 'p', k = key(0)) => `at://${did(letter)}/org.itfti.project/${k}`;
const supports = (over = {}, project = { name: 'Tool Library', uri: pageUri() }) => ({
  $type: 'org.itfti.supports', project, createdAt: '2026-03-01T00:00:00.000Z', ...over,
});
const group = (name, over = {}) => ({
  $type: 'org.itfti.group', kind: 'guild', name, summary: `\n  ${name} keeps a practice going.\nSecond line.`,
  createdAt: '2026-01-01T00:00:00.000Z', ...over,
});
const account = (letter, entries, groupRecord = group(`Guild ${letter.toUpperCase()}`)) => ({
  did: did(letter), handle: `${letter}.example.test`, displayName: `Holder ${letter}`, group: groupRecord,
  entries: entries.map((record, i) => ({ key: key(i + 1), record, cid: null })),
});

function index(suppressed = new Set()) {
  const store = fakeStore();
  return { store, supportsIndex: createSupportsIndex({ store, suppressed }) };
}

const lookup = (supportsIndex, uri = pageUri(), options = {}) => supportsIndex.byProject(uri, { now: NOW, ...options });

test('a project page query must be an org.itfti.project at:// URI with a DID authority', () => {
  assert.deepEqual(projectPageRef(pageUri()), { did: did('p'), key: key(0) });
  for (const bad of [
    '', 'not a uri', `at://p.example.test/org.itfti.project/${key(0)}`, `at://${did('p')}/org.itfti.funding/${key(0)}`,
    `at://${did('p')}/org.itfti.project`, `at://${did('p')}/org.itfti.project/${key(0)}/extra`, `https://${did('p')}/org.itfti.project/${key(0)}`,
  ]) assert.equal(projectPageRef(bad), null, bad);
  assert.equal(index().supportsIndex.byProject('not a uri'), null);
});

test('a support is indexed on create, replaced on update and dropped on delete', () => {
  const { store, supportsIndex } = index();
  assert.equal(supportsIndex.upsert(account('a', [supports({ covers: 'Peer review' })])), true);
  assert.ok(store.dirty.includes('supports'));
  const [found] = lookup(supportsIndex).supports;
  assert.deepEqual(found, {
    uri: `at://${did('a')}/org.itfti.supports/${key(1)}`, did: did('a'), handle: 'a.example.test', displayName: 'Holder a',
    guild: { name: 'Guild A', summary: 'Guild A keeps a practice going.' },
    record: supports({ covers: 'Peer review' }),
  });
  supportsIndex.upsert(account('a', [supports({ covers: 'Maintenance' })]));
  assert.equal(lookup(supportsIndex).supports[0].record.covers, 'Maintenance');
  supportsIndex.upsert(account('a', [supports({}, { name: 'Elsewhere', uri: pageUri('q') })]));
  assert.deepEqual(lookup(supportsIndex).supports, [], 'a support moved to another page leaves this one');
  assert.equal(lookup(supportsIndex, pageUri('q')).supports.length, 1);
  assert.equal(supportsIndex.remove(did('a')), true);
  assert.deepEqual(lookup(supportsIndex, pageUri('q')), { supports: [] });
  assert.equal(supportsIndex.upsert(account('a', [])), false, 'no supports means removal');
});

test('invalid records are skipped, and an account with none left is not indexed', () => {
  const { supportsIndex } = index();
  supportsIndex.upsert(account('a', [
    supports({ status: 'x'.repeat(40) }),
    { ...supports(), $type: 'org.itfti.funding' },
    supports({}, { name: '   ', uri: pageUri() }),
    supports({ covers: 'Valid' }),
  ]));
  assert.deepEqual(lookup(supportsIndex).supports.map((s) => s.record.covers), ['Valid']);
  assert.equal(supportsIndex.upsert(account('b', [supports({ createdAt: 'yesterday' })])), false);
  assert.ok(!supportsIndex.dids().includes(did('b')));
});

test('supports that name no project page by a DID URI are kept but never found', () => {
  const { supportsIndex } = index();
  supportsIndex.upsert(account('a', [
    supports({}, { name: 'No page' }),
    supports({}, { name: 'Handle authority', uri: `at://p.example.test/org.itfti.project/${key(0)}` }),
    supports({}, { name: 'Other collection', uri: `at://${did('p')}/org.itfti.funding/${key(0)}` }),
    supports({}, { name: 'Wrong did', did: did('q'), uri: pageUri() }),
  ]));
  assert.ok(supportsIndex.dids().includes(did('a')));
  assert.deepEqual(lookup(supportsIndex).supports, []);
  assert.deepEqual(lookup(supportsIndex, `at://${did('p')}/org.itfti.project/${key(9)}`).supports, []);
});

test('an account without a valid guild record is indexed but left out unless asked for', () => {
  const { supportsIndex } = index();
  supportsIndex.upsert(account('a', [supports()], null));
  supportsIndex.upsert(account('b', [supports()], group('Bad', { kind: 'club' })));
  supportsIndex.upsert(account('c', [supports()], group('', { summary: undefined })));
  assert.deepEqual(supportsIndex.dids().sort(), [did('a'), did('b'), did('c')]);
  const listed = lookup(supportsIndex).supports;
  assert.deepEqual(listed.map((s) => [s.did, s.guild]), [[did('c'), { name: '', summary: '' }]], 'a valid guild with no name still counts');
  const all = lookup(supportsIndex, pageUri(), { includeWithoutGuild: true }).supports;
  assert.equal(all.length, 3);
  assert.deepEqual(all.filter((s) => s.guild === null).map((s) => s.did).sort(), [did('a'), did('b')]);
});

test('suppressed supporters and suppressed project pages are left out', () => {
  const suppressed = new Set();
  const { supportsIndex } = index(suppressed);
  supportsIndex.upsert(account('a', [supports()]));
  supportsIndex.upsert(account('b', [supports()]));
  suppressed.add(did('b'));
  assert.deepEqual(lookup(supportsIndex).supports.map((s) => s.did), [did('a')], 'suppressed after indexing');
  assert.equal(supportsIndex.upsert(account('b', [supports()])), false, 'never stored once suppressed');
  suppressed.add(did('p'));
  assert.deepEqual(lookup(supportsIndex).supports, []);
});

test('one entry per guild: ongoing first, then ended, newest first, capped', () => {
  const { supportsIndex } = index();
  supportsIndex.upsert(account('a', [
    supports({ covers: 'a old ongoing', createdAt: '2026-01-01T00:00:00.000Z' }),
    supports({ covers: 'a new ended', createdAt: '2026-06-01T00:00:00.000Z', status: 'ended' }),
  ]));
  supportsIndex.upsert(account('b', [supports({ covers: 'b ended by period', createdAt: '2026-09-01T00:00:00.000Z', periodEnd: '2026-10-31T23:59:59.999Z' })]));
  supportsIndex.upsert(account('c', [supports({ covers: 'c new ongoing', createdAt: '2026-05-01T00:00:00.000Z', status: 'ongoing' })]));
  supportsIndex.upsert(account('d', [supports({ covers: 'd older ended', createdAt: '2026-02-01T00:00:00.000Z', status: 'ended' })]));
  assert.deepEqual(lookup(supportsIndex).supports.map((s) => s.record.covers),
    ['c new ongoing', 'a old ongoing', 'b ended by period', 'd older ended']);

  const { supportsIndex: many } = index();
  for (let i = 0; i < MAX_SUPPORTERS + 5; i++) {
    const letter = `x${String(i).padStart(3, '0')}`;
    many.upsert({ ...account('a', [supports({ createdAt: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() })]), did: `did:plc:${letter}${'z'.repeat(20)}` });
  }
  const capped = lookup(many).supports;
  assert.equal(capped.length, MAX_SUPPORTERS);
  assert.equal(capped[0].record.createdAt, new Date(Date.UTC(2026, 0, 1, 0, MAX_SUPPORTERS + 4)).toISOString());
});

test('the index is saved and restored with the other stores', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'supports-'));
  try {
    const first = createStore({ dir, logger: stubLogger() });
    createSupportsIndex({ store: first, suppressed: new Set() }).upsert(account('a', [supports({ covers: 'Saved' })]));
    assert.equal(await first.saveNow(), true);
    const second = createStore({ dir, logger: stubLogger() });
    const restored = createSupportsIndex({ store: second, suppressed: new Set() });
    await second.load();
    assert.deepEqual(lookup(restored).supports.map((s) => [s.did, s.guild.name, s.record.covers]), [[did('a'), 'Guild A', 'Saved']]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('GET /api/supports answers with CORS open, 400 on a bad project URI and an empty list when none match', async () => {
  const { supportsIndex } = index();
  supportsIndex.upsert(account('a', [supports()]));
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const server = await listen(createApp({ profileIndex, supportsIndex }));
  const base = `http://127.0.0.1:${server.address().port}/api/supports`;
  try {
    const res = await fetch(`${base}?project=${encodeURIComponent(pageUri())}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.deepEqual(body.supports.map((s) => [s.did, s.handle, s.guild.name]), [[did('a'), 'a.example.test', 'Guild A']]);
    const empty = await fetch(`${base}?project=${encodeURIComponent(pageUri('q'))}`);
    assert.deepEqual(await empty.json(), { supports: [] });
    for (const query of ['', '?project=', `?project=${encodeURIComponent('at://p.example.test/org.itfti.project/x')}`,
      `?project=${encodeURIComponent(pageUri())}&project=${encodeURIComponent(pageUri())}`, `?project=${'a'.repeat(4000)}`]) {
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
    assert.equal((await fetch(`http://127.0.0.1:${without.address().port}/api/supports?project=${encodeURIComponent(pageUri())}`)).status, 404);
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

test('Jetstream follows supports and guild records, and each event re-reads the account', async () => {
  FakeSocket.instances = [];
  const { supportsIndex } = index();
  const reads = [];
  let current = account('a', [supports({ covers: 'First' })]);
  const routes = createGuildRoutes({
    supportsIndex, suppressed: new Set(), logger: stubLogger(),
    readSupports: async (d) => { reads.push(d); return current; },
  });
  const timers = { setTimeout: () => ({}), clearTimeout() {} };
  const js = createJetstream({
    url: 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile',
    cursorStore: createCursorStore(fakeStore()), routes, WebSocketImpl: FakeSocket, timers, logger: stubLogger(),
  });
  js.start();
  const ws = FakeSocket.instances[0];
  const wanted = new URL(ws.url).searchParams.getAll('wantedCollections');
  assert.ok(wanted.includes('org.itfti.supports') && wanted.includes('org.itfti.group'));
  const commit = (collection, rkey, operation, time_us) => ({ did: did('a'), time_us, kind: 'commit', commit: { collection, rkey, operation } });
  const settle = () => new Promise((r) => setImmediate(r));

  ws.send(commit('org.itfti.supports', key(1), 'create', 1));
  await settle();
  assert.equal(lookup(supportsIndex).supports[0].record.covers, 'First');

  current = account('a', [supports({ covers: 'First' })], null);
  ws.send(commit('org.itfti.group', 'self', 'delete', 2));
  await settle();
  assert.deepEqual(lookup(supportsIndex).supports, [], 'deleting the guild record hides its supports');

  ws.send(commit('org.itfti.group', 'other', 'create', 3));
  await settle();
  assert.equal(reads.length, 2, 'a guild record at another key is ignored');

  current = account('a', [supports({ covers: 'Edited' })]);
  ws.send(commit('org.itfti.group', 'self', 'update', 4));
  await settle();
  assert.equal(lookup(supportsIndex).supports[0].record.covers, 'Edited');

  current = null;
  ws.send(commit('org.itfti.supports', key(1), 'delete', 5));
  await settle();
  assert.ok(!supportsIndex.dids().includes(did('a')));
  js.stop();
});

test('the re-check lists accounts by the supports collection', async () => {
  const { supportsIndex } = index();
  const urls = [];
  await createBackfill({
    profileIndex: supportsIndex, relayUrl: 'https://relay.example.test', collection: 'org.itfti.supports', label: 'guild supports record',
    readProfile: async () => account('a', [supports({ covers: 'Backfilled' })]),
    fetcher: async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ repos: [{ did: did('a') }] }), { headers: { 'content-type': 'application/json' } }); },
    suppressed: new Set(), logger: stubLogger(),
  }).run();
  assert.equal(new URL(urls[0]).searchParams.get('collection'), 'org.itfti.supports');
  assert.equal(lookup(supportsIndex).supports[0].record.covers, 'Backfilled');
});

// A fetcher that answers like plc.directory, a PDS and the Bluesky appview.
const CID = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
function guildFetcher({ records, groupReply }) {
  const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  const A = did('a');
  return async (url) => {
    const u = new URL(url);
    if (u.host === 'plc.directory') {
      return json(200, { id: A, alsoKnownAs: ['at://a.example.test'], service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: 'https://pds.example.test' }] });
    }
    if (u.pathname.endsWith('com.atproto.repo.listRecords')) {
      return json(200, { records: records.map((value, i) => ({ uri: `at://${A}/org.itfti.supports/${key(i + 1)}`, cid: CID, value })) });
    }
    if (u.pathname.endsWith('com.atproto.repo.getRecord')) return groupReply(json, A);
    if (u.pathname.endsWith('app.bsky.actor.getProfile')) return json(200, { did: A, handle: 'a.example.test', displayName: 'Holder a' });
    return json(404, {});
  };
}

test('readSupports takes the valid supports and the guild record, or null for a missing or invalid one', async () => {
  const lookupAddress = async () => [{ address: '93.184.216.34', family: 4 }];
  const records = [supports({ covers: 'Valid' }), supports({ createdAt: 'bad' })];
  const read = (groupReply) => createIdentity({ lookup: lookupAddress, fetcher: guildFetcher({ records, groupReply }) }).readSupports(did('a'));

  const found = await read((json, A) => json(200, { uri: `at://${A}/org.itfti.group/self`, cid: CID, value: group('Guild A') }));
  assert.equal(found.handle, 'a.example.test');
  assert.equal(found.group.name, 'Guild A');
  assert.deepEqual(found.entries.map((e) => e.record.covers), ['Valid']);

  assert.equal((await read((json) => json(400, { error: 'RecordNotFound' }))).group, null);
  assert.equal((await read((json, A) => json(200, { uri: `at://${A}/org.itfti.group/self`, cid: CID, value: group('X', { kind: 'club' }) }))).group, null);
  await assert.rejects(() => read((json) => json(500, {})), 'a failed guild read throws, keeping the old entry');
  assert.equal(await createIdentity({ lookup: lookupAddress, fetcher: guildFetcher({ records: [], groupReply: (json) => json(500, {}) }) }).readSupports(did('a')), null);
});
