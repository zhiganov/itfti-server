import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createJetstream, createCursorStore, createProfileEventHandler } from '../src/index/jetstream.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { InvalidProfileError } from '../src/atproto/identity.js';
import { did, entry, fakeStore, stubLogger } from './helpers.js';

const URL_BASE = 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile';

class FakeSocket extends EventEmitter {
  static instances = [];
  constructor(url, options) {
    super();
    this.url = url;
    this.options = options;
    this.terminated = false;
    this.pings = [];
    FakeSocket.instances.push(this);
  }
  ping(data, callback) {
    this.pings.push(data);
    this.pingCallback = callback;
  }
  pong(data = this.pings.at(-1)) { this.emit('pong', Buffer.from(data)); }
  send(msg) { this.emit('message', Buffer.from(JSON.stringify(msg))); }
  drop() { this.emit('close', 1006, Buffer.alloc(0)); }
  terminate() { this.terminated = true; }
}

// Fire timers by hand, keeping canceled and unref'ed handles observable.
function fakeTimers() {
  const pending = [];
  return {
    records: [],
    get pending() { return pending.map((timer) => timer.ms); },
    setTimeout(fn, ms) {
      const timer = { fn, ms, unrefed: false, unref() { this.unrefed = true; } };
      pending.push(timer);
      this.records.push(timer);
      return timer;
    },
    clearTimeout(timer) {
      const i = pending.indexOf(timer);
      if (i !== -1) pending.splice(i, 1);
    },
    fire() { pending.shift()?.fn(); },
  };
}

const commit = (letter, operation, time_us, over = {}) => ({
  did: did(letter),
  time_us,
  kind: 'commit',
  commit: {
    operation,
    collection: 'org.itfti.profile',
    rkey: 'self',
    ...(operation === 'delete' ? {} : { record: { summary: 'untrusted body' }, cid: 'x' }),
    ...over,
  },
});

function setup({ saved, onEvent, url = URL_BASE } = {}) {
  FakeSocket.instances = [];
  const store = fakeStore();
  const cursorStore = createCursorStore(store);
  if (saved) cursorStore.set(saved);
  const events = [];
  const timers = fakeTimers();
  const logger = stubLogger();
  const js = createJetstream({
    url,
    cursorStore,
    onEvent: onEvent || (async (e) => { events.push(e); }),
    WebSocketImpl: FakeSocket,
    timers,
    logger,
  });
  return { js, events, timers, store, cursorStore, logger };
}

const settle = () => new Promise((r) => setImmediate(r));

test('connects without a cursor the first time and with the saved cursor after', () => {
  setup().js.start();
  assert.equal(FakeSocket.instances[0].url, URL_BASE);
  assert.deepEqual(FakeSocket.instances[0].options, {
    perMessageDeflate: false,
    handshakeTimeout: 10_000,
  });
  setup({ saved: 1700000000000000 }).js.start();
  assert.equal(FakeSocket.instances[0].url, `${URL_BASE}&cursor=1700000000000000`);
});

test('a plain Jetstream URL gets its collection and saved cursor as query parameters', () => {
  setup({ saved: 500, url: 'wss://jetstream.example.test/subscribe' }).js.start();
  const url = new URL(FakeSocket.instances[0].url);
  assert.equal(url.pathname, '/subscribe');
  assert.equal(url.searchParams.get('wantedCollections'), 'org.itfti.profile');
  assert.equal(url.searchParams.get('cursor'), '500');
});

test('a handshake with no open event is terminated at the deadline and retried', () => {
  const { js, timers, logger } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  assert.deepEqual(timers.pending, [10_000]);
  timers.fire();
  assert.equal(ws.terminated, true);
  assert.deepEqual(timers.pending, [1000]);
  assert.deepEqual(logger.logs.warn, ['Jetstream handshake deadline expired']);
  timers.fire();
  assert.equal(FakeSocket.instances.length, 2);
});

test('hands over create, update and delete in order and saves time_us after each', async () => {
  const { js, events, cursorStore, store } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('open');
  ws.send(commit('a', 'create', 101));
  ws.send(commit('a', 'update', 102));
  ws.send(commit('a', 'delete', 103));
  await settle();
  assert.deepEqual(events.map((e) => [e.operation, e.did]), [
    ['create', did('a')],
    ['update', did('a')],
    ['delete', did('a')],
  ]);
  assert.equal(cursorStore.get(), 103);
  assert.ok(store.dirty.includes('jetstream'));
});

test('ignores other kinds, collections and rkeys and bad JSON, but still advances the cursor', async () => {
  const { js, events, cursorStore } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('open');
  ws.send({ did: did('a'), time_us: 5, kind: 'identity', identity: {} });
  ws.send(commit('a', 'create', 6, { collection: 'app.bsky.feed.post' }));
  ws.send(commit('a', 'create', 7, { rkey: 'other' }));
  ws.emit('message', Buffer.from('not json'));
  await settle();
  assert.equal(events.length, 0);
  assert.equal(cursorStore.get(), 7);
});

test('after a disconnect it resumes from the saved cursor, backing off 1s doubling to 60s', async () => {
  const { js, timers } = setup();
  js.start();
  FakeSocket.instances[0].emit('open');
  FakeSocket.instances[0].send(commit('a', 'create', 500));
  await settle();
  FakeSocket.instances[0].drop();
  timers.fire();
  assert.equal(FakeSocket.instances[1].url, `${URL_BASE}&cursor=500`);
  // The next sockets fail before handling a message or completing a heartbeat.
  for (const [i, delay] of [2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000].entries()) {
    FakeSocket.instances[i + 1].drop();
    assert.deepEqual(timers.pending, [delay]);
    timers.fire();
  }
  // A successful message resets the backoff.
  FakeSocket.instances[9].emit('open');
  FakeSocket.instances[9].send(commit('a', 'update', 600));
  await settle();
  FakeSocket.instances[9].drop();
  assert.deepEqual(timers.pending, [1000]);
  timers.fire();
  assert.equal(FakeSocket.instances[10].url, `${URL_BASE}&cursor=600`);
});

test('matching pongs keep a quiet socket healthy and reset retry backoff', () => {
  const { js, timers, cursorStore } = setup({ saved: 777 });
  js.start();
  FakeSocket.instances[0].drop();
  timers.fire();
  const ws = FakeSocket.instances[1];
  ws.emit('open');
  assert.deepEqual(timers.pending, [30_000]);
  timers.fire();
  assert.deepEqual(timers.pending, [10_000]);
  const firstPing = ws.pings[0];
  ws.pong();
  assert.deepEqual(timers.pending, [30_000]);
  timers.fire();
  assert.notDeepEqual(ws.pings[1], firstPing);
  ws.pong(firstPing);
  assert.deepEqual(timers.pending, [10_000], 'a prior challenge must not cancel the deadline');
  ws.pong();
  assert.deepEqual(timers.pending, [30_000]);
  assert.equal(ws.terminated, false);
  assert.equal(FakeSocket.instances.length, 2);
  assert.equal(cursorStore.get(), 777);
  assert.ok(timers.records.every((timer) => timer.unrefed));
  ws.drop();
  assert.deepEqual(timers.pending, [1000], 'close cancels the next ping and uses the reset backoff');
});

for (const pong of ['no', 'wrong']) {
  test(`${pong} pong by the deadline causes termination and reconnect from the processed time_us`, async () => {
    const { js, timers, cursorStore, logger } = setup({ saved: 499 });
    js.start();
    const ws = FakeSocket.instances[0];
    ws.emit('open');
    timers.fire();
    if (pong === 'wrong') ws.pong(Buffer.from('not the challenge'));
    ws.send(commit('a', 'create', 500));
    await settle();
    assert.deepEqual(timers.pending, [10_000], 'profile traffic cannot clear the pong deadline');
    assert.equal(cursorStore.get(), 500);
    timers.fire();
    assert.equal(ws.terminated, true);
    assert.deepEqual(timers.pending, [1000]);
    assert.deepEqual(logger.logs.warn, ['Jetstream pong deadline expired']);
    ws.drop();
    timers.fire();
    assert.equal(FakeSocket.instances[1].url, `${URL_BASE}&cursor=500`);
  });
}

test('close clears the pong deadline and schedules one reconnect', () => {
  const { js, timers } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('open');
  timers.fire();
  ws.drop();
  assert.equal(ws.terminated, false);
  assert.deepEqual(timers.pending, [1000]);
});

test('an error clears the pong deadline and terminates, and error plus close schedule one reconnect', () => {
  const { js, timers } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('open');
  timers.fire();
  ws.emit('error', new Error('fictional connection error'));
  ws.drop();
  assert.equal(ws.terminated, true);
  assert.deepEqual(timers.pending, [1000]);
});

for (const label of ['handshake deadline', 'next ping', 'pong deadline']) {
  test(`stop() terminates the socket and cancels the ${label} without reconnecting`, () => {
    const { js, timers } = setup();
    js.start();
    const ws = FakeSocket.instances[0];
    if (label !== 'handshake deadline') ws.emit('open');
    if (label === 'pong deadline') timers.fire();
    js.stop();
    ws.drop();
    assert.equal(ws.terminated, true);
    assert.deepEqual(timers.pending, []);
    timers.fire();
    assert.equal(FakeSocket.instances.length, 1);
  });
}

test('stop() cancels a pending reconnect', () => {
  const { js, timers } = setup();
  js.start();
  FakeSocket.instances[0].drop();
  assert.deepEqual(timers.pending, [1000]);
  js.stop();
  assert.deepEqual(timers.pending, []);
  timers.fire();
  assert.equal(FakeSocket.instances.length, 1);
});

test('late events and a ping callback from an old socket do not affect its replacement', async () => {
  const { js, timers, events, cursorStore, logger } = setup({ saved: 111 });
  js.start();
  const old = FakeSocket.instances[0];
  old.emit('open');
  timers.fire();
  old.drop();
  timers.fire();

  const current = FakeSocket.instances[1];
  current.emit('open');
  timers.fire();
  old.emit('open');
  old.pong(current.pings[0]);
  old.emit('error', new Error('late error'));
  old.send(commit('a', 'create', 999));
  old.drop();
  old.pingCallback(new Error('late write error'));
  await settle();

  assert.deepEqual(timers.pending, [10_000]);
  assert.equal(current.terminated, false);
  assert.equal(cursorStore.get(), 111);
  assert.deepEqual(events, []);
  assert.deepEqual(logger.logs.warn, []);
  current.pong();
  assert.deepEqual(timers.pending, [30_000]);
});

for (const failure of ['throws', 'reports a write error']) {
  test(`a ping that ${failure} clears the deadline and reconnects`, () => {
    const { js, timers, logger } = setup();
    js.start();
    const ws = FakeSocket.instances[0];
    if (failure === 'throws') ws.ping = () => { throw new Error('fictional ping failure'); };
    ws.emit('open');
    timers.fire();
    if (failure !== 'throws') ws.pingCallback(new Error('fictional ping failure'));
    assert.equal(ws.terminated, true);
    assert.deepEqual(timers.pending, [1000]);
    assert.deepEqual(logger.logs.warn, ['Could not send a Jetstream ping']);
    timers.fire();
    assert.equal(FakeSocket.instances.length, 2);
  });
}

test('an onEvent failure is logged and the stream keeps going', async () => {
  let n = 0;
  const { js, cursorStore, logger } = setup({
    onEvent: async () => { if (++n === 1) throw new Error('boom'); },
  });
  js.start();
  FakeSocket.instances[0].emit('open');
  FakeSocket.instances[0].send(commit('a', 'create', 1));
  FakeSocket.instances[0].send(commit('a', 'create', 2));
  await settle();
  assert.equal(n, 2);
  assert.equal(logger.logs.error.length, 1);
  assert.equal(cursorStore.get(), 2);
});

test('event handler re-reads the record instead of trusting the body, and removes when it is gone', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const reads = [];
  const records = new Map([[did('a'), entry('a', { summary: 'Real summary' })]]);
  const handle = createProfileEventHandler({
    profileIndex: index,
    readProfile: async (d) => { reads.push(d); return records.get(d) || null; },
    logger: stubLogger(),
  });
  await handle({ did: did('a'), operation: 'create', record: { summary: 'untrusted body' } });
  assert.equal(index.get(did('a')).record.summary, 'Real summary');
  assert.deepEqual(reads, [did('a')]);
  // The record vanished from the PDS before our re-read: it leaves the index.
  records.delete(did('a'));
  await handle({ did: did('a'), operation: 'update' });
  assert.equal(index.get(did('a')), null);
  // A delete event removes without reading.
  records.set(did('a'), entry('a'));
  await handle({ did: did('a'), operation: 'update' });
  assert.ok(index.get(did('a')));
  reads.length = 0;
  await handle({ did: did('a'), operation: 'delete' });
  assert.equal(index.get(did('a')), null);
  assert.deepEqual(reads, []);
});

test('event handler keeps the existing entry and logs when the read fails', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  index.upsert(entry('a'));
  const logger = stubLogger();
  const handle = createProfileEventHandler({
    profileIndex: index,
    readProfile: async () => { throw new Error('pds down'); },
    logger,
  });
  await handle({ did: did('a'), operation: 'update' });
  assert.ok(index.get(did('a')));
  assert.equal(logger.logs.error.length, 1);
});

test('event handler evicts an entry when its PDS returns a confirmed invalid profile', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  index.upsert(entry('a'));
  const handle = createProfileEventHandler({
    profileIndex: index,
    readProfile: async () => { throw new InvalidProfileError(); },
    logger: stubLogger(),
  });
  await handle({ did: did('a'), operation: 'update' });
  assert.equal(index.get(did('a')), null);
});

test('an old invalid read does not evict a newer index update, even with the same CID', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const previous = entry('a');
  index.upsert(previous);
  const read = Promise.withResolvers();
  const handle = createProfileEventHandler({
    profileIndex: index,
    readProfile: () => read.promise,
    logger: stubLogger(),
  });
  const pending = handle({ did: did('a'), operation: 'update' });
  index.upsert({ ...previous, handle: 'fresh.example.test' });
  read.reject(new InvalidProfileError());
  await pending;
  assert.equal(index.get(did('a')).handle, 'fresh.example.test');
});

test('event handler never indexes a suppressed DID', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set([did('b')]) });
  const handle = createProfileEventHandler({ profileIndex: index, readProfile: async () => entry('b'), logger: stubLogger() });
  await handle({ did: did('b'), operation: 'create' });
  assert.equal(index.get(did('b')), null);
  assert.deepEqual(index.dids(), []);
});

test('event handler checks suppression before any network read', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set([did('b')]) });
  let reads = 0;
  const handle = createProfileEventHandler({
    profileIndex: index,
    readProfile: async () => { reads++; return entry('b'); },
    suppressed: new Set([did('b')]),
    logger: stubLogger(),
  });
  await handle({ did: did('b'), operation: 'create' });
  assert.equal(reads, 0);
});

test('a synchronous WebSocket constructor failure schedules a reconnect', () => {
  const timers = fakeTimers();
  const logger = stubLogger();
  let attempts = 0;
  class Throwing {
    constructor() { attempts++; if (attempts === 1) throw new Error('bad url'); }
    on() {}
  }
  const js = createJetstream({
    url: URL_BASE, cursorStore: createCursorStore(fakeStore()), onEvent: async () => {},
    WebSocketImpl: Throwing, timers, logger,
  });
  js.start();
  assert.equal(logger.logs.error.length, 1);
  assert.deepEqual(timers.pending, [1000]);
  timers.fire();
  assert.equal(attempts, 2);
});

test('a rejection in message handling cannot stall later messages', async () => {
  const { js, cursorStore, logger } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('open');
  const original = cursorStore.set;
  let first = true;
  cursorStore.set = (v) => { if (first) { first = false; throw new Error('store broke'); } original(v); };
  ws.send(commit('a', 'create', 1));
  ws.send(commit('a', 'create', 2));
  await settle();
  assert.equal(logger.logs.error.length, 1);
  assert.equal(cursorStore.get(), 2);
});
