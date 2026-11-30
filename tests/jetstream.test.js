import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createJetstream, createCursorStore, createProfileEventHandler } from '../src/index/jetstream.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, entry, fakeStore, stubLogger } from './helpers.js';

const URL_BASE = 'wss://jetstream.example.test/subscribe?wantedCollections=org.itfti.profile';

class FakeSocket {
  static instances = [];
  constructor(url) {
    this.url = url;
    this.listeners = {};
    this.closed = false;
    FakeSocket.instances.push(this);
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  emit(type, event = {}) {
    for (const fn of this.listeners[type] || []) fn(event);
  }
  send(msg) { this.emit('message', { data: JSON.stringify(msg) }); }
  drop() { this.emit('close', {}); }
  close() { this.closed = true; }
}

// Timers the test fires by hand, recording each requested delay.
function fakeTimers() {
  const pending = [];
  return {
    delays: [],
    setTimeout(fn, ms) { this.delays.push(ms); const t = { fn, cleared: false }; pending.push(t); return t; },
    clearTimeout(t) { t.cleared = true; },
    fire() { const t = pending.shift(); if (t && !t.cleared) t.fn(); },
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

function setup({ saved, onEvent } = {}) {
  FakeSocket.instances = [];
  const store = fakeStore();
  const cursorStore = createCursorStore(store);
  if (saved) cursorStore.set(saved);
  const events = [];
  const timers = fakeTimers();
  const logger = stubLogger();
  const js = createJetstream({
    url: URL_BASE,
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
  setup({ saved: 1700000000000000 }).js.start();
  assert.equal(FakeSocket.instances[0].url, `${URL_BASE}&cursor=1700000000000000`);
});

test('hands over create, update and delete in order and saves time_us after each', async () => {
  const { js, events, cursorStore, store } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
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
  ws.send({ did: did('a'), time_us: 5, kind: 'identity', identity: {} });
  ws.send(commit('a', 'create', 6, { collection: 'app.bsky.feed.post' }));
  ws.send(commit('a', 'create', 7, { rkey: 'other' }));
  ws.emit('message', { data: 'not json' });
  await settle();
  assert.equal(events.length, 0);
  assert.equal(cursorStore.get(), 7);
});

test('after a disconnect it resumes from the saved cursor, backing off 1s doubling to 60s', async () => {
  const { js, timers } = setup();
  js.start();
  FakeSocket.instances[0].send(commit('a', 'create', 500));
  await settle();
  FakeSocket.instances[0].drop();
  timers.fire();
  assert.equal(FakeSocket.instances[1].url, `${URL_BASE}&cursor=500`);
  // No message arrives on the next sockets, so the delay keeps doubling to its cap.
  for (let i = 1; i < 9; i++) {
    FakeSocket.instances[i].drop();
    timers.fire();
  }
  assert.deepEqual(timers.delays, [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  // A successful message resets the backoff.
  FakeSocket.instances[9].send(commit('a', 'update', 600));
  await settle();
  FakeSocket.instances[9].drop();
  assert.equal(timers.delays.at(-1), 1000);
  timers.fire();
  assert.equal(FakeSocket.instances[10].url, `${URL_BASE}&cursor=600`);
});

test('an error closes the socket, and error plus close schedule one reconnect', () => {
  const { js, timers } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  ws.emit('error', {});
  ws.drop();
  assert.equal(ws.closed, true);
  assert.equal(timers.delays.length, 1);
});

test('stop() closes the socket and does not reconnect', () => {
  const { js, timers } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  js.stop();
  ws.drop();
  timers.fire();
  assert.equal(ws.closed, true);
  assert.equal(FakeSocket.instances.length, 1);
});

test('an onEvent failure is logged and the stream keeps going', async () => {
  let n = 0;
  const { js, cursorStore, logger } = setup({
    onEvent: async () => { if (++n === 1) throw new Error('boom'); },
  });
  js.start();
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
    addEventListener() {}
    close() {}
  }
  const js = createJetstream({
    url: URL_BASE, cursorStore: createCursorStore(fakeStore()), onEvent: async () => {},
    WebSocketImpl: Throwing, timers, logger,
  });
  js.start();
  assert.equal(logger.logs.error.length, 1);
  assert.equal(timers.delays.length, 1);
  timers.fire();
  assert.equal(attempts, 2);
});

test('a rejection in message handling cannot stall later messages', async () => {
  const { js, cursorStore, logger } = setup();
  js.start();
  const ws = FakeSocket.instances[0];
  const original = cursorStore.set;
  let first = true;
  cursorStore.set = (v) => { if (first) { first = false; throw new Error('store broke'); } original(v); };
  ws.send(commit('a', 'create', 1));
  ws.send(commit('a', 'create', 2));
  await settle();
  assert.equal(logger.logs.error.length, 1);
  assert.equal(cursorStore.get(), 2);
});
