import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createStore } from '../src/store.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, entry, fakeStore, stubLogger } from './helpers.js';

function make(opts = {}) {
  const store = fakeStore();
  const index = createProfileIndex({ store, suppressed: new Set(), ...opts });
  return { store, index };
}

test('upsert, get and remove round trip, and mark the store dirty', () => {
  const { store, index } = make();
  index.upsert(entry('a'));
  assert.equal(index.get(did('a')).handle, 'a.example.test');
  assert.equal(index.get(did('a')).cid, 'cid-a');
  assert.ok(store.dirty.includes('profiles'));
  store.dirty.length = 0;
  assert.equal(index.remove(did('a')), true);
  assert.equal(index.get(did('a')), null);
  assert.ok(store.dirty.includes('profiles'));
  assert.equal(index.remove(did('a')), false);
});

test('search matches handle, summary and areas case-insensitively', () => {
  const { index } = make();
  index.upsert(entry('a', { handle: 'Alice.Example.Test', summary: 'Weaving', areas: ['Pottery'] }));
  index.upsert(entry('b', { handle: 'bob.example.test', summary: 'Teaches POTTERY classes' }));
  index.upsert(entry('c', { handle: 'carol.example.test', summary: 'Gardening', areas: ['Soil'] }));
  const dids = (q) => index.search({ q }).profiles.map((p) => p.did).sort();
  assert.deepEqual(dids('alice'), [did('a')]);
  assert.deepEqual(dids('pottery'), [did('a'), did('b')]);
  assert.deepEqual(dids('SOIL'), [did('c')]);
  assert.deepEqual(dids('nothing matches this'), []);
  assert.equal(index.search({ q: '' }).profiles.length, 3);
  assert.equal(index.search({}).profiles.length, 3);
});

test('results are newest first by updatedAt or createdAt, then by DID', () => {
  const { index } = make();
  index.upsert(entry('a', { createdAt: '2026-01-01T00:00:00Z' }));
  index.upsert(entry('b', { createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-03-01T00:00:00Z' }));
  index.upsert(entry('c', { createdAt: '2026-01-31T19:00:00-05:00' }));
  index.upsert(entry('d', { createdAt: '2026-02-01T00:00:00Z' }));
  assert.deepEqual(
    index.search({}).profiles.map((p) => p.did),
    [did('b'), did('c'), did('d'), did('a')],
  );
});

test('version stamps are kept until the last reader finishes, then discarded', () => {
  const { index } = make();
  const first = index.trackChanges();
  const second = index.trackChanges();
  index.remove(did('a'));
  const version = index.version(did('a'));
  assert.ok(version > 0);
  first();
  assert.equal(index.version(did('a')), version);
  second();
  assert.equal(index.version(did('a')), 0);
  index.upsert(entry('b'));
  assert.equal(index.version(did('b')), 0);
});

test('limit defaults to 20, clamps to 1..100, and the cursor pages through', () => {
  const { index } = make();
  const letters = 'abcdefghijklmnopqrstuvwxyz'.split('');
  letters.forEach((l, i) => index.upsert(entry(l, { createdAt: `2026-01-${String(i + 1).padStart(2, '0')}T00:00:00Z` })));
  assert.equal(index.search({}).profiles.length, 20);
  assert.equal(index.search({ limit: 1000 }).profiles.length, 26);
  assert.equal(index.search({ limit: 0 }).profiles.length, 1);
  assert.equal(index.search({ limit: -5 }).profiles.length, 1);
  assert.equal(index.search({ limit: 'junk' }).profiles.length, 20);
  const first = index.search({ limit: 10 });
  assert.equal(first.profiles.length, 10);
  assert.match(first.cursor, /^[A-Za-z0-9_-]+$/);
  const second = index.search({ limit: 10, cursor: first.cursor });
  const third = index.search({ limit: 10, cursor: second.cursor });
  assert.equal(third.profiles.length, 6);
  assert.equal(third.cursor, null);
  const all = [...first.profiles, ...second.profiles, ...third.profiles].map((p) => p.did);
  assert.equal(new Set(all).size, 26);
  assert.equal(index.search({ limit: 26 }).cursor, null);
  // An unreadable cursor starts from the beginning rather than failing.
  assert.equal(index.search({ cursor: '!!!' }).profiles[0].did, did('z'));
});

test('suppressed DIDs are never stored, found or served, even if added later', () => {
  const suppressed = new Set([did('b')]);
  const { index } = make({ suppressed });
  index.upsert(entry('a'));
  assert.equal(index.upsert(entry('b')), false);
  assert.equal(index.get(did('b')), null);
  assert.deepEqual(index.search({}).profiles.map((p) => p.did), [did('a')]);
  // A DID suppressed after it was indexed disappears at once.
  suppressed.add(did('a'));
  assert.equal(index.get(did('a')), null);
  assert.deepEqual(index.search({}).profiles, []);
  assert.equal(index.dids().includes(did('a')), true, 'dids() still lists it so backfill can remove it');
});

test('results expose only did, handle, displayName, record and cid', () => {
  const { index } = make();
  index.upsert(entry('a'));
  assert.deepEqual(Object.keys(index.get(did('a'))).sort(), ['cid', 'did', 'displayName', 'handle', 'record']);
  assert.deepEqual(Object.keys(index.search({}).profiles[0]).sort(), ['cid', 'did', 'displayName', 'handle', 'record']);
});

test('the index survives a restart through the store', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-index-'));
  try {
    const a = createStore({ dir, logger: stubLogger() });
    const indexA = createProfileIndex({ store: a, suppressed: new Set() });
    indexA.upsert(entry('a'));
    await a.saveNow();
    const b = createStore({ dir, logger: stubLogger() });
    const indexB = createProfileIndex({ store: b, suppressed: new Set() });
    await b.load();
    assert.equal(indexB.get(did('a')).cid, 'cid-a');
    assert.ok(indexB.dids().includes(did('a')));
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('search matches the display name, and entries saved without one read back empty', () => {
  const { index } = make();
  index.upsert(entry('a', { displayName: 'Alice Weaver' }));
  index.upsert(entry('b'));
  assert.deepEqual(index.search({ q: 'weaver' }).profiles.map((p) => p.did), [did('a')]);
  assert.equal(index.get(did('a')).displayName, 'Alice Weaver');
  const { displayName, ...old } = entry('c');
  index.upsert(old);
  assert.equal(index.get(did('c')).displayName, '');
});
