import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackfill } from '../src/index/backfill.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, entry, fakeStore, stubLogger } from './helpers.js';

const RELAY = 'https://relay.example.test';

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// pages: array of { repos: [letters], cursor? }; the request cursor selects the page.
function fakeRelay(pages, calls = []) {
  return async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    assert.equal(u.origin, RELAY);
    assert.equal(u.pathname, '/xrpc/com.atproto.sync.listReposByCollection');
    assert.equal(u.searchParams.get('collection'), 'org.itfti.profile');
    assert.equal(u.searchParams.get('limit'), '1000');
    const at = Number(u.searchParams.get('cursor') || 0);
    const page = pages(at);
    if (page === 'fail') return json({}, 500);
    return json({ repos: page.repos.map((l) => ({ did: did(l) })), ...(page.cursor ? { cursor: String(page.cursor) } : {}) });
  };
}

function setup({ pages, profiles = {}, suppressed = new Set(), calls = [] }) {
  const index = createProfileIndex({ store: fakeStore(), suppressed });
  const logger = stubLogger();
  const reads = [];
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async (d) => {
      reads.push(d);
      const letter = d.slice(8, 9);
      if (profiles[letter] instanceof Error) throw profiles[letter];
      return profiles[letter] ? entry(letter, { summary: profiles[letter] }) : null;
    },
    fetcher: fakeRelay(pages, calls),
    suppressed,
    relayUrl: RELAY,
    logger,
  });
  return { index, logger, backfill, reads, calls };
}

test('pages through the relay, indexes found profiles and skips accounts with no record', async () => {
  const { index, backfill, calls } = setup({
    pages: (at) => (at === 0 ? { repos: ['a', 'b'], cursor: 1 } : { repos: ['c'] }),
    profiles: { a: 'Alpha work', c: 'Gamma work' },
  });
  await backfill.run();
  assert.equal(calls.length, 2);
  assert.match(calls[1], /cursor=1/);
  assert.equal(index.get(did('a')).record.summary, 'Alpha work');
  assert.equal(index.get(did('b')), null);
  assert.ok(index.get(did('c')));
});

test('a record that vanished is removed: both a DID the relay dropped and one whose read is now empty', async () => {
  const { index, backfill } = setup({
    pages: () => ({ repos: ['a', 'b'] }),
    profiles: { a: 'Alpha work' }, // b is listed but its record is gone
  });
  index.upsert(entry('b'));
  index.upsert(entry('z')); // no longer listed by the relay
  await backfill.run();
  assert.ok(index.get(did('a')));
  assert.equal(index.get(did('b')), null);
  assert.equal(index.get(did('z')), null);
  assert.deepEqual(index.dids(), [did('a')]);
});

test('a listing that fails part way removes nothing', async () => {
  const { index, backfill, logger } = setup({
    pages: (at) => (at === 0 ? { repos: ['a'], cursor: 1 } : 'fail'),
    profiles: { a: 'Alpha work' },
  });
  index.upsert(entry('z'));
  await backfill.run();
  assert.ok(index.get(did('z')), 'z is kept because the listing was incomplete');
  assert.equal(logger.logs.error.length, 1);
});

test('stops after 100 pages with a logged error and removes nothing', async () => {
  const calls = [];
  const { index, backfill, logger } = setup({
    pages: (at) => ({ repos: ['a'], cursor: at + 1 }),
    profiles: { a: 'Alpha work' },
    calls,
  });
  index.upsert(entry('z'));
  await backfill.run();
  assert.equal(calls.length, 100);
  assert.ok(index.get(did('z')));
  assert.match(logger.logs.error.join('\n'), /100 pages/);
});

test('a failed read keeps the existing entry and does not count as removal', async () => {
  const { index, backfill, logger } = setup({
    pages: () => ({ repos: ['a'] }),
    profiles: { a: new Error('pds down') },
  });
  index.upsert(entry('a', { summary: 'Old summary' }));
  await backfill.run();
  assert.equal(index.get(did('a')).record.summary, 'Old summary');
  assert.equal(logger.logs.error.length, 1);
});

test('a suppressed DID is not read, not indexed, and dropped if already indexed', async () => {
  const suppressed = new Set();
  const { index, backfill, reads } = setup({
    pages: () => ({ repos: ['a', 'b'] }),
    profiles: { a: 'Alpha work', b: 'Beta work' },
    suppressed,
  });
  index.upsert(entry('b'));
  suppressed.add(did('b'));
  await backfill.run();
  assert.deepEqual(reads, [did('a')]);
  assert.deepEqual(index.dids().sort(), [did('a')]);
});

test('start() runs at once and then on a timer; stop() clears it', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  let runs = 0;
  const timers = [];
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async () => null,
    fetcher: async () => { runs++; return json({ repos: [] }); },
    relayUrl: RELAY,
    logger: stubLogger(),
    setInterval: (fn, ms) => { const t = { fn, ms, cleared: false, unref() { this.unrefed = true; } }; timers.push(t); return t; },
    clearInterval: (t) => { t.cleared = true; },
  });
  backfill.start();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 1);
  assert.equal(timers[0].ms, 6 * 60 * 60 * 1000);
  assert.equal(timers[0].unrefed, true);
  timers[0].fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(runs, 2);
  backfill.stop();
  assert.equal(timers[0].cleared, true);
});

test('overlapping runs are skipped', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  let runs = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async () => null,
    fetcher: async () => { runs++; await gate; return json({ repos: [] }); },
    relayUrl: RELAY,
    logger: stubLogger(),
  });
  const first = backfill.run();
  await backfill.run();
  release();
  await first;
  assert.equal(runs, 1);
});

// Holds a read open so a Jetstream-style change can land while the backfill waits.
function raceSetup(listing) {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const logger = stubLogger();
  let release;
  let markStarted;
  const gate = new Promise((r) => { release = r; });
  const started = new Promise((r) => { markStarted = r; });
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async () => { markStarted(); await gate; return entry('a', { summary: 'Stale snapshot' }); },
    fetcher: async () => json({ repos: listing.map((l) => ({ did: did(l) })) }),
    relayUrl: RELAY,
    logger,
  });
  return { index, logger, backfill, release, started };
}

test('a delete that lands during a read is not undone by the backfill', async () => {
  const { index, backfill, release, started } = raceSetup(['a']);
  index.upsert(entry('a', { summary: 'Before' }));
  const run = backfill.run();
  await started;
  index.remove(did('a')); // Jetstream delete
  release();
  await run;
  assert.equal(index.get(did('a')), null);
});

test('a newer update that lands during a read wins over the backfill snapshot', async () => {
  const { index, backfill, release, started } = raceSetup(['a']);
  const run = backfill.run();
  await started;
  index.upsert(entry('a', { summary: 'Fresh from Jetstream' }));
  release();
  await run;
  assert.equal(index.get(did('a')).record.summary, 'Fresh from Jetstream');
});

test('a profile added by Jetstream after the listing is not removed as stale', async () => {
  const { index, backfill, release, started } = raceSetup(['a']);
  const run = backfill.run();
  await started;
  index.upsert(entry('n', { summary: 'New since listing' }));
  release();
  await run;
  assert.ok(index.get(did('n')));
});

test('an empty page that still has a cursor is an error and removes nothing', async () => {
  const { index, backfill, logger } = setup({ pages: () => ({ repos: [], cursor: 5 }) });
  index.upsert(entry('z'));
  await backfill.run();
  assert.ok(index.get(did('z')));
  assert.match(logger.logs.error.join('\n'), /empty page/);
});

test('an empty complete listing does not wipe a non-empty index', async () => {
  const { index, backfill, logger } = setup({ pages: () => ({ repos: [] }) });
  index.upsert(entry('z'));
  await backfill.run();
  assert.ok(index.get(did('z')));
  assert.match(logger.logs.error.join('\n'), /refused to remove/);
});

test('a listing that would remove more than half the index removes nothing', async () => {
  const { index, backfill, logger } = setup({
    pages: () => ({ repos: ['a'] }),
    profiles: { a: 'Alpha work' },
  });
  for (const l of ['b', 'c', 'd']) index.upsert(entry(l));
  await backfill.run();
  assert.deepEqual(index.dids().sort(), [did('a'), did('b'), did('c'), did('d')]);
  assert.match(logger.logs.error.join('\n'), /refused to remove 3 of 4/);
});
