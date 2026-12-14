import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackfill } from '../src/index/backfill.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { InvalidProfileError } from '../src/atproto/identity.js';
import { boundedFetch } from '../src/rules/transport.js';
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

test('the real relay response guard accepts a page of 1,001 fictional accounts', async (t) => {
  const base32 = 'abcdefghijklmnopqrstuvwxyz234567';
  const repos = Array.from({ length: 1001 }, (_, i) => ({
    did: `${did('a').slice(0, -2)}${base32[i >> 5]}${base32[i & 31]}`,
  }));
  const requests = t.mock.method(globalThis, 'fetch', async (input) => {
    const url = new URL(input);
    assert.equal(url.origin, RELAY);
    return url.searchParams.has('cursor')
      ? json({ repos: [{ did: did('b') }] })
      : json({ repos, cursor: 'next-page' });
  });
  const logger = stubLogger();
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  index.upsert(entry('z'));
  const reads = new Set();
  const backfill = createBackfill({
    profileIndex: index, relayUrl: RELAY, logger, suppressed: new Set(),
    readProfile: async (actor) => {
      reads.add(actor);
      return actor === did('a') ? entry('a') : actor === did('b') ? entry('b') : null;
    },
  });

  await backfill.run();
  assert.equal(requests.mock.callCount(), 2);
  assert.match(requests.mock.calls[1].arguments[0], /cursor=next-page/);
  assert.equal(reads.size, 1003);
  assert.deepEqual(index.dids().sort(), [did('a'), did('b')]);
  assert.deepEqual(logger.logs.error, []);
  await assert.rejects(boundedFetch(RELAY, {}, async () => json({ repos })), /unexpectedly long list/);
});

test('relay pages over the item or streamed byte limit do not remove profiles', async () => {
  for (const [response, message] of [
    [json({ repos: Array.from({ length: 2001 }, () => ({ did: did('a') })) }), /unexpectedly long list/],
    [new Response(' '.repeat(512 * 1024 + 1)), /exceeded 512 KiB/],
  ]) {
    const logger = stubLogger();
    const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
    index.upsert(entry('z'));
    const reads = [];
    const backfill = createBackfill({
      profileIndex: index, relayUrl: RELAY, logger,
      fetcher: async () => response,
      readProfile: async (actor) => { reads.push(actor); return null; },
    });

    await backfill.run();
    assert.deepEqual(reads, []);
    assert.deepEqual(index.dids(), [did('z')]);
    assert.equal(logger.logs.error.length, 1);
    assert.match(logger.logs.error[0], message);
  }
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

test('a confirmed invalid listed record is removed while a network error keeps the old entry', async () => {
  const { index, backfill, logger } = setup({
    pages: () => ({ repos: ['a', 'b'] }),
    profiles: { a: new InvalidProfileError(), b: new Error('pds unavailable') },
  });
  index.upsert(entry('a'));
  index.upsert(entry('b', { summary: 'Keep until the source can be checked' }));
  await backfill.run();
  assert.equal(index.get(did('a')), null);
  assert.equal(index.get(did('b')).record.summary, 'Keep until the source can be checked');
  assert.equal(logger.logs.warn.length, 1);
  assert.match(logger.logs.warn[0], /removed an invalid profile/);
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
function raceSetup(listing, { result = entry('a', { summary: 'Stale snapshot' }), error } = {}) {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const logger = stubLogger();
  let release;
  let markStarted;
  const gate = new Promise((r) => { release = r; });
  const started = new Promise((r) => { markStarted = r; });
  const backfill = createBackfill({
    profileIndex: index,
    readProfile: async () => {
      markStarted();
      await gate;
      if (error) throw error;
      return result;
    },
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

test('an invalid read that finishes after a newer update cannot remove that update', async () => {
  const { index, backfill, release, started, logger } = raceSetup(['a'], { error: new InvalidProfileError() });
  index.upsert(entry('a', { summary: 'Before' }));
  const run = backfill.run();
  await started;
  index.upsert(entry('a', { summary: 'Fresh from Jetstream' }));
  release();
  await run;
  assert.equal(index.get(did('a')).record.summary, 'Fresh from Jetstream');
  assert.deepEqual(logger.logs.warn, []);
});

test('a missing profile source read cannot erase a newer update', async () => {
  const { index, backfill, release, started } = raceSetup([], { result: null });
  index.upsert(entry('a', { summary: 'Before' }));
  const run = backfill.run();
  await started;
  index.upsert(entry('a', { summary: 'New since the source read began' }));
  release();
  await run;
  assert.equal(index.get(did('a')).record.summary, 'New since the source read began');
});

test('a missing profile source read cannot resurrect a concurrent deletion', async () => {
  const { index, backfill, release, started } = raceSetup([]);
  index.upsert(entry('a'));
  const run = backfill.run();
  await started;
  index.remove(did('a'));
  release();
  await run;
  assert.equal(index.get(did('a')), null);
});

test('an empty page that still has a cursor is an error and removes nothing', async () => {
  const { index, backfill, logger } = setup({ pages: () => ({ repos: [], cursor: 5 }) });
  index.upsert(entry('z'));
  await backfill.run();
  assert.ok(index.get(did('z')));
  assert.match(logger.logs.error.join('\n'), /empty page/);
});

test('an empty complete listing keeps entries whose source cannot be checked', async () => {
  const { index, backfill, logger } = setup({
    pages: () => ({ repos: [] }),
    profiles: { z: new Error('pds unavailable') },
  });
  index.upsert(entry('z'));
  await backfill.run();
  assert.ok(index.get(did('z')));
  assert.match(logger.logs.error.join('\n'), /refused to remove/);
});

test('a listing cannot remove more than half the index without confirmed source reads', async () => {
  const { index, backfill, logger } = setup({
    pages: () => ({ repos: ['a'] }),
    profiles: {
      a: 'Alpha work',
      b: new Error('pds unavailable'),
      c: new Error('pds unavailable'),
      d: new Error('pds unavailable'),
    },
  });
  for (const l of ['b', 'c', 'd']) index.upsert(entry(l));
  await backfill.run();
  assert.deepEqual(index.dids().sort(), [did('a'), did('b'), did('c'), did('d')]);
  assert.match(logger.logs.error.join('\n'), /refused to remove 3 of 4/);
});

test('the last profile is removed when an empty relay listing is confirmed at its PDS', async () => {
  const { index, backfill, reads, logger } = setup({ pages: () => ({ repos: [] }) });
  index.upsert(entry('z'));
  await backfill.run();
  assert.deepEqual(reads, [did('z')]);
  assert.deepEqual(index.dids(), []);
  assert.doesNotMatch(logger.logs.error.join('\n'), /refused to remove/);
});

test('a bad empty relay listing does not remove a profile that still exists at its PDS', async () => {
  const { index, backfill, reads } = setup({
    pages: () => ({ repos: [] }),
    profiles: { z: 'Current source record' },
  });
  index.upsert(entry('z', { summary: 'Old cached record' }));
  await backfill.run();
  assert.deepEqual(reads, [did('z')]);
  assert.equal(index.get(did('z')).record.summary, 'Current source record');
});

test('confirmed source removals are applied even when they exceed half the index', async () => {
  const { index, backfill, reads, logger } = setup({
    pages: () => ({ repos: ['a'] }),
    profiles: { a: 'Alpha work' },
  });
  for (const l of ['a', 'b', 'c']) index.upsert(entry(l));
  await backfill.run();
  assert.deepEqual(reads.sort(), [did('a'), did('b'), did('c')]);
  assert.deepEqual(index.dids(), [did('a')]);
  assert.doesNotMatch(logger.logs.error.join('\n'), /refused to remove/);
});

test('an invalid missing source record is removed even when it is the only indexed profile', async () => {
  const { index, backfill } = setup({
    pages: () => ({ repos: [] }),
    profiles: { z: new InvalidProfileError() },
  });
  index.upsert(entry('z'));
  await backfill.run();
  assert.deepEqual(index.dids(), []);
});

test('the existing small relay-removal fallback applies only after failed source reads', async () => {
  const { index, backfill, reads, logger } = setup({
    pages: () => ({ repos: ['a', 'b'] }),
    profiles: { a: 'Alpha work', b: 'Beta work', z: new Error('pds unavailable') },
  });
  for (const l of ['a', 'b', 'z']) index.upsert(entry(l));
  await backfill.run();
  assert.ok(reads.includes(did('z')), 'relay absence alone is no longer the first removal decision');
  assert.equal(index.get(did('z')), null);
  assert.deepEqual(index.dids().sort(), [did('a'), did('b')]);
  assert.doesNotMatch(logger.logs.error.join('\n'), /refused to remove/);
});

test('a failed source read cannot fall back to removing a profile updated while another read waits', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  for (const l of ['a', 'b', 'c']) index.upsert(entry(l));
  let release;
  let markStarted;
  const gate = new Promise((resolve) => { release = resolve; });
  const started = new Promise((resolve) => { markStarted = resolve; });
  const backfill = createBackfill({
    profileIndex: index,
    fetcher: fakeRelay(() => ({ repos: ['a'] })),
    readProfile: async (d) => {
      if (d === did('a')) return entry('a');
      if (d === did('b')) throw new Error('pds unavailable');
      markStarted();
      await gate;
      return null;
    },
    relayUrl: RELAY,
    logger: stubLogger(),
  });
  const run = backfill.run();
  await started;
  await new Promise((resolve) => setImmediate(resolve));
  index.upsert(entry('b', { summary: 'Newer than the failed read' }));
  release();
  await run;
  assert.equal(index.get(did('b')).record.summary, 'Newer than the failed read');
  assert.equal(index.get(did('c')), null);
});

test('missing-profile confirmation keeps the existing five-read concurrency limit', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  for (const l of 'abcdefgh') index.upsert(entry(l));
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let active = 0;
  let peak = 0;
  const backfill = createBackfill({
    profileIndex: index,
    fetcher: fakeRelay(() => ({ repos: [] })),
    readProfile: async () => {
      active++;
      peak = Math.max(peak, active);
      await gate;
      active--;
      return null;
    },
    relayUrl: RELAY,
    logger: stubLogger(),
  });
  const run = backfill.run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 5);
  release();
  await run;
  assert.equal(active, 0);
  assert.equal(peak, 5);
  assert.deepEqual(index.dids(), []);
});

test('a missing profile updated before its queued confirmation is skipped', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  for (const l of 'abcdef') index.upsert(entry(l));
  const reads = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const backfill = createBackfill({
    profileIndex: index,
    fetcher: fakeRelay(() => ({ repos: [] })),
    readProfile: async (d) => {
      reads.push(d);
      await gate;
      return null;
    },
    relayUrl: RELAY,
    logger: stubLogger(),
  });
  const run = backfill.run();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads.length, 5);
  index.upsert(entry('f', { summary: 'New while other confirmations waited' }));
  release();
  await run;
  assert.ok(!reads.includes(did('f')));
  assert.deepEqual(index.dids(), [did('f')]);
  assert.equal(index.get(did('f')).record.summary, 'New while other confirmations waited');
});
