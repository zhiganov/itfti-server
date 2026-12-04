import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createPending, MAX_PENDING_PER_DID, PENDING_TTL_MS } from '../src/confirm/pending.js';
import { createStore } from '../src/store.js';
import { did } from './helpers.js';

const owner = { did: did('a'), clientId: 'client-a' };
const other = { did: did('b'), clientId: 'client-b' };
const WAIT_LIMIT = 50_000;
const EXPIRED = { status: 'expired' };
const STILL_WAITING = { status: 'still_waiting' };

function prepare(pending, action = 'project_publish', connection = owner) {
  return pending.create({
    did: connection.did,
    action,
    candidate: { name: 'Fictional repair project' },
    expectedCid: 'cid-fake',
    binding: { clientId: connection.clientId },
  });
}

function mockTime(t) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1_000 });
  return t.mock.timers;
}

const decisions = [
  ['project_publish', {
    status: 'approved',
    uris: [`at://${owner.did}/org.itfti.project/example`],
    publicUrl: `https://app.itfti.org/project/${owner.did}/example`,
    details: { written: ['project'] },
  }],
  ['theory_retry', { status: 'partial', details: { written: ['project'] } }],
  ['project_unpublish', { status: 'cancelled' }],
  ['theory_unpublish', { status: 'changes_requested', note: 'Please revise the title.' }],
];

for (const [action, result] of decisions) {
  test(`${action} returns ${result.status} to held and later waits`, async (t) => {
    mockTime(t);
    const clearTimer = t.mock.method(globalThis, 'clearTimeout');
    const pending = createPending();
    const { id, expiresAt } = prepare(pending, action);
    const expected = {
      did: owner.did,
      action,
      candidate: { name: 'Fictional repair project' },
      expectedCid: 'cid-fake',
      binding: { clientId: owner.clientId },
      createdAt: Date.now(),
      expiresAt: Date.parse(expiresAt),
    };
    const preview = pending.peek(id);
    assert.deepEqual(preview, expected);
    preview.binding.clientId = other.clientId;
    preview.candidate.name = 'Altered title';
    assert.equal(pending.settle(id, result), false, 'a decision requires a claim');
    assert.equal(pending.take(id), null);
    assert.deepEqual(pending.peek(id), expected);
    assert.equal(pending.isClaimed(id), false);

    const controller = new AbortController();
    const first = pending.wait(id, { ...owner, signal: controller.signal });
    const claimed = pending.claim(id);
    assert.deepEqual(claimed, expected);
    assert.equal(pending.isClaimed(id), true);
    claimed.binding.clientId = other.clientId;
    const second = pending.wait(id, owner);
    assert.equal(pending.peek(id), null);
    assert.equal(pending.take(id), null);
    assert.equal(pending.claim(id), null);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 1);

    const supplied = structuredClone(result);
    assert.equal(pending.settle(id, supplied), true);
    assert.equal(pending.isClaimed(id), false);
    supplied.status = 'altered';
    if (supplied.details) supplied.details.written.push('altered');
    assert.equal(pending.settle(id, { status: 'cancelled' }), false);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(clearTimer.mock.callCount(), 2);
    const received = await first;
    assert.deepEqual(received, result);
    received.status = 'altered';
    if (received.details) received.details.written.push('altered');
    assert.deepEqual(await second, result);
    assert.deepEqual(await pending.wait(id, owner), result);
    assert.equal(pending.peek(id), null);
    assert.equal(pending.take(id), null);
    assert.equal(pending.claim(id), null);
  });
}

test('wait is capped at 50 seconds and a timeout does not consume the id', async (t) => {
  const timers = mockTime(t);
  const pending = createPending();
  const { id } = prepare(pending);
  const controller = new AbortController();
  let result;
  const first = pending.wait(id, { ...owner, timeoutMs: 1_000_000, signal: controller.signal })
    .then((value) => { result = value; });
  timers.tick(WAIT_LIMIT - 1);
  await Promise.resolve();
  assert.equal(result, undefined);
  timers.tick(1);
  await first;
  assert.deepEqual(result, STILL_WAITING);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);

  const next = pending.wait(id, owner);
  pending.claim(id);
  pending.settle(id, { status: 'cancelled' });
  assert.deepEqual(await next, { status: 'cancelled' });
});

test('a short timeout only ends its own wait', async (t) => {
  const timers = mockTime(t);
  const pending = createPending();
  const { id } = prepare(pending);
  const short = pending.wait(id, { ...owner, timeoutMs: 25 });
  const long = pending.wait(id, owner);
  timers.tick(25);
  assert.deepEqual(await short, STILL_WAITING);
  pending.claim(id);
  pending.settle(id, { status: 'cancelled' });
  assert.deepEqual(await long, { status: 'cancelled' });
});

test('wait requires the same DID and client before and after a decision', async () => {
  const pending = createPending();
  const { id } = prepare(pending);
  const unavailable = { name: 'Error', message: 'This confirmation is unavailable for this connection.' };
  const wrongDid = { ...owner, did: other.did };
  const wrongClient = { ...owner, clientId: other.clientId };
  await assert.rejects(pending.wait(id, wrongDid), unavailable);
  await assert.rejects(pending.wait(id, wrongClient), unavailable);
  await assert.rejects(pending.wait(id, { did: owner.did }), unavailable);
  pending.claim(id);
  await assert.rejects(pending.wait(id, wrongClient), unavailable);
  const result = { status: 'changes_requested', note: 'This note is private.' };
  pending.settle(id, result);
  await assert.rejects(pending.wait(id, wrongDid), unavailable);
  await assert.rejects(pending.wait(id, wrongClient), unavailable);
  assert.deepEqual(await pending.wait(id, owner), result);
});

test('expiry wakes held waits and removes decisions at the original deadline', async (t) => {
  const timers = mockTime(t);
  const pending = createPending();
  const processing = prepare(pending).id;
  const decided = prepare(pending).id;
  timers.tick(PENDING_TTL_MS - 10);
  pending.claim(processing);
  pending.claim(decided);
  pending.settle(decided, { status: 'cancelled' });
  const controller = new AbortController();
  const held = pending.wait(processing, { ...owner, signal: controller.signal });
  timers.tick(9);
  assert.deepEqual(await pending.wait(decided, owner), { status: 'cancelled' });
  timers.tick(1);
  assert.deepEqual(await held, EXPIRED);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.deepEqual(await pending.wait(decided, owner), EXPIRED);
  assert.deepEqual(await pending.wait('unknown', owner), EXPIRED);
  assert.deepEqual(await pending.wait('a'.repeat(43), owner), EXPIRED);
  assert.equal(pending.settle(processing, { status: 'approved' }), false);
  assert.equal(pending.claim(processing), null);
});

test('disconnect clears its waiter and leaves other waits and the action intact', async (t) => {
  mockTime(t);
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const pending = createPending();
  const { id } = prepare(pending);
  const controller = new AbortController();
  const disconnected = pending.wait(id, { ...owner, signal: controller.signal });
  const connected = pending.wait(id, owner);
  const rejected = assert.rejects(disconnected, { name: 'AbortError' });
  assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
  controller.abort();
  await rejected;
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(clearTimer.mock.callCount(), 1);
  await assert.rejects(pending.wait(id, { ...owner, signal: controller.signal }), { name: 'AbortError' });
  pending.claim(id);
  pending.settle(id, { status: 'cancelled' });
  assert.deepEqual(await connected, { status: 'cancelled' });
});

test('removeAll revokes waiting, processing and settled actions for one DID', async (t) => {
  mockTime(t);
  const clearTimer = t.mock.method(globalThis, 'clearTimeout');
  const pending = createPending();
  const waiting = prepare(pending).id;
  const processing = prepare(pending).id;
  const decided = prepare(pending).id;
  const unaffected = prepare(pending, 'project_publish', other).id;
  pending.claim(processing);
  pending.claim(decided);
  pending.claim(unaffected);
  pending.settle(decided, { status: 'changes_requested', note: 'Private.' });
  const controller = new AbortController();
  const waits = Promise.all([
    pending.wait(waiting, { ...owner, signal: controller.signal }),
    pending.wait(processing, { ...owner, signal: controller.signal }),
  ]);
  pending.removeAll(owner.did);
  assert.deepEqual(await waits, [EXPIRED, EXPIRED]);
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  assert.equal(clearTimer.mock.callCount(), 2);
  assert.equal(pending.claim(waiting), null);
  assert.equal(pending.isClaimed(processing), false);
  assert.equal(pending.isClaimed(unaffected), true);
  assert.equal(pending.settle(processing, { status: 'cancelled' }), false);
  assert.deepEqual(await pending.wait(decided, owner), EXPIRED);
});

test('isClaimed expires a claim and wakes waiters before their timers run', async (t) => {
  mockTime(t);
  let now = Date.now();
  const pending = createPending({ now: () => now });
  const { id } = prepare(pending);
  pending.claim(id);
  const held = pending.wait(id, owner);
  now += PENDING_TTL_MS - 1;
  assert.equal(pending.isClaimed(id), true);
  now += 1;
  assert.equal(pending.isClaimed(id), false);
  assert.deepEqual(await held, EXPIRED);
  assert.equal(pending.settle(id, { status: 'cancelled' }), false);
});

test('expiry sweep wakes held waits before their timer runs', async () => {
  let now = 1_000;
  const pending = createPending({ now: () => now });
  const { id } = prepare(pending);
  const held = pending.wait(id, owner);
  now += PENDING_TTL_MS;
  prepare(pending);
  assert.deepEqual(await held, EXPIRED);
  assert.equal(pending.claim(id), null);
});

test('cap eviction wakes held waits on an evicted approvable action', async (t) => {
  mockTime(t);
  const pending = createPending();
  const { id } = prepare(pending);
  const held = pending.wait(id, owner);
  for (let i = 0; i < MAX_PENDING_PER_DID; i++) prepare(pending);
  assert.deepEqual(await held, EXPIRED);
  assert.equal(pending.claim(id), null);
  assert.equal(pending.take(id), null);
  assert.equal(pending.settle(id, { status: 'approved' }), false);
  assert.deepEqual(await pending.wait(id, owner), EXPIRED);
});

test('the cap preserves processing and settled actions until their original expiry', async (t) => {
  const timers = mockTime(t);
  const pending = createPending();
  const processing = prepare(pending).id;
  const decided = prepare(pending).id;
  pending.claim(processing);
  pending.claim(decided);
  const result = { status: 'changes_requested', note: 'Keep this decision.' };
  pending.settle(decided, result);
  const held = pending.wait(processing, owner);

  timers.tick(10);
  for (let i = 0; i <= MAX_PENDING_PER_DID; i++) {
    prepare(pending);
    pending.create({ did: owner.did, action: 'publish' });
  }
  assert.equal(pending.peek(processing), null);
  assert.equal(pending.take(processing), null);
  assert.equal(pending.claim(processing), null);
  assert.deepEqual(await pending.wait(decided, owner), result);
  assert.equal(pending.settle(processing, { status: 'cancelled' }), true);
  assert.deepEqual(await held, { status: 'cancelled' });

  timers.tick(PENDING_TTL_MS - 10);
  assert.deepEqual(await pending.wait(decided, owner), EXPIRED);
  assert.deepEqual(await pending.wait(processing, owner), EXPIRED);
});

test('only the encrypted pending store persists claims and decisions', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-project-pending-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const key = Buffer.alloc(32, 7).toString('base64');
  const store = createStore({ dir, key });
  const pending = createPending({ store });
  const processing = prepare(pending).id;
  const decided = prepare(pending).id;
  assert.equal(await store.saveNow(), true);
  pending.claim(processing);
  pending.claim(decided);
  assert.equal(await store.saveNow(), true);
  const result = { status: 'changes_requested', note: 'Private note for the draft.' };
  pending.settle(decided, result);
  assert.equal(await store.saveNow(), true);
  assert.deepEqual(await fs.readdir(dir), ['pending-writes.enc']);
  const raw = await fs.readFile(path.join(dir, 'pending-writes.enc'), 'utf8');
  for (const text of [owner.did, owner.clientId, processing, decided, result.note]) assert.ok(!raw.includes(text));

  const reloadedStore = createStore({ dir, key });
  const reloaded = createPending({ store: reloadedStore });
  await reloadedStore.load();
  assert.equal(reloaded.peek(processing), null);
  assert.equal(reloaded.take(processing), null);
  assert.equal(reloaded.claim(processing), null);
  assert.equal(reloaded.isClaimed(processing), true);
  assert.deepEqual(await reloaded.wait(processing, { ...owner, timeoutMs: 0 }), STILL_WAITING);
  assert.deepEqual(await reloaded.wait(decided, owner), result);
  await assert.rejects(reloaded.wait(decided, other), /unavailable for this connection/);
});

test('project operations do not consume profile pending actions', async () => {
  const pending = createPending();
  const { id } = pending.create({ did: owner.did, action: 'publish', candidate: { summary: 'Profile' } });
  const profile = pending.peek(id);
  assert.equal(pending.claim(id), null);
  assert.equal(pending.isClaimed(id), false);
  assert.equal(pending.isClaimed('a'.repeat(43)), false);
  assert.equal(pending.settle(id, { status: 'cancelled' }), false);
  assert.deepEqual(await pending.wait(id, owner), EXPIRED);
  assert.equal(pending.take(id), profile);
  assert.equal(pending.peek(id), null);
  assert.equal(pending.take(id), null);
});
