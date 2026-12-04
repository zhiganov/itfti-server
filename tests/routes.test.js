import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, entry, fakeStore, listen } from './helpers.js';

async function withServer(profileIndex, fn) {
  const server = await listen(createApp({ profileIndex }));
  try {
    await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

function seeded(suppressed = new Set()) {
  const index = createProfileIndex({ store: fakeStore(), suppressed });
  index.upsert(entry('a', { handle: 'alice.example.test', summary: 'Repair guides', areas: ['Repair'], createdAt: '2026-01-02T00:00:00Z' }));
  index.upsert(entry('b', { handle: 'bob.example.test', summary: 'Gardening', createdAt: '2026-01-01T00:00:00Z' }));
  return index;
}

test('GET /api/profiles lists profiles with CORS open', async () => {
  await withServer(seeded(), async (base) => {
    const res = await fetch(`${base}/api/profiles`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.deepEqual(body.profiles.map((p) => p.did), [did('a'), did('b')]);
    assert.deepEqual(Object.keys(body.profiles[0]).sort(), ['cid', 'did', 'displayName', 'handle', 'record']);
    assert.equal(body.cursor, null);
  });
});

test('q filters, limit pages and the cursor continues', async () => {
  await withServer(seeded(), async (base) => {
    const found = await (await fetch(`${base}/api/profiles?q=GARDEN`)).json();
    assert.deepEqual(found.profiles.map((p) => p.did), [did('b')]);
    const first = await (await fetch(`${base}/api/profiles?limit=1`)).json();
    assert.equal(first.profiles.length, 1);
    assert.ok(first.cursor);
    const second = await (await fetch(`${base}/api/profiles?limit=1&cursor=${first.cursor}`)).json();
    assert.deepEqual(second.profiles.map((p) => p.did), [did('b')]);
    assert.equal(second.cursor, null);
  });
});

test('limit=1000 is clamped to 100', async () => {
  const index = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const chars = 'abcdefghijklmnopqrstuvwxyz234567';
  let n = 0;
  for (const x of chars) {
    for (const y of chars) {
      if (n++ >= 130) break;
      index.upsert({ ...entry('a'), did: `did:plc:${x}${y}${'a'.repeat(22)}` });
    }
  }
  await withServer(index, async (base) => {
    const body = await (await fetch(`${base}/api/profiles?limit=1000`)).json();
    assert.equal(body.profiles.length, 100);
    assert.ok(body.cursor);
  });
});

test('GET /api/profiles/:did returns one profile with CORS open', async () => {
  await withServer(seeded(), async (base) => {
    const res = await fetch(`${base}/api/profiles/${did('a')}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.deepEqual(Object.keys(body).sort(), ['cid', 'did', 'displayName', 'handle', 'record']);
    assert.equal(body.handle, 'alice.example.test');
  });
});

test('an unknown DID is 404 and a malformed DID is 400', async () => {
  await withServer(seeded(), async (base) => {
    assert.equal((await fetch(`${base}/api/profiles/${did('c')}`)).status, 404);
    assert.equal((await fetch(`${base}/api/profiles/not-a-did`)).status, 400);
    assert.equal((await fetch(`${base}/api/profiles/${encodeURIComponent('did:plc:short')}`)).status, 400);
  });
});

test('a suppressed DID is 404 and absent from the list, even if suppressed after indexing', async () => {
  const suppressed = new Set();
  const index = seeded(suppressed);
  await withServer(index, async (base) => {
    assert.equal((await fetch(`${base}/api/profiles/${did('a')}`)).status, 200);
    suppressed.add(did('a'));
    assert.equal((await fetch(`${base}/api/profiles/${did('a')}`)).status, 404);
    const list = await (await fetch(`${base}/api/profiles`)).json();
    assert.deepEqual(list.profiles.map((p) => p.did), [did('b')]);
  });
});

test('a profile removed from the index disappears from the API at once', async () => {
  const index = seeded();
  await withServer(index, async (base) => {
    assert.equal((await fetch(`${base}/api/profiles/${did('b')}`)).status, 200);
    index.remove(did('b'));
    assert.equal((await fetch(`${base}/api/profiles/${did('b')}`)).status, 404);
    const list = await (await fetch(`${base}/api/profiles?q=garden`)).json();
    assert.deepEqual(list.profiles, []);
  });
});

test('/health has no CORS header and the routes are absent without an index', async () => {
  const server = await listen(createApp());
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const res = await fetch(`${base}/health`);
    assert.equal(res.headers.get('access-control-allow-origin'), null);
    assert.equal((await fetch(`${base}/api/profiles`)).status, 404);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
