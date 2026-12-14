import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createStore } from '../src/store.js';

const makeKey = () => crypto.randomBytes(32).toString('base64');

function stubLogger() {
  const logs = { info: [], warn: [], error: [], log: [] };
  const mk = (k) => (...a) => logs[k].push(a.join(' '));
  return { logs, info: mk('info'), warn: mk('warn'), error: mk('error'), log: mk('log') };
}

async function withDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'itfti-store-'));
  try {
    await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

const DID = 'did:plc:fictionalalice123';
const TOKEN = 'secret-access-token-xyz';

test('round trip restores plain and encrypted maps', async () => {
  await withDir(async (dir) => {
    const key = makeKey();
    const a = createStore({ dir, key, logger: stubLogger() });
    const sessions = new Map([[DID, { token: TOKEN }]]);
    const index = new Map([['one', { did: DID }]]);
    a.register('sessions', sessions, { encrypted: true });
    a.register('index', index);
    a.markDirty('sessions');
    a.markDirty('index');
    await a.saveNow();

    const b = createStore({ dir, key, logger: stubLogger() });
    const s2 = new Map();
    const i2 = new Map();
    b.register('sessions', s2, { encrypted: true });
    b.register('index', i2);
    await b.load();
    assert.deepEqual(s2.get(DID), { token: TOKEN });
    assert.deepEqual(i2.get('one'), { did: DID });
  });
});

test('encrypted file contains no plain DIDs or tokens and uses a fresh IV per save', async () => {
  await withDir(async (dir) => {
    const store = createStore({ dir, key: makeKey(), logger: stubLogger() });
    store.register('sessions', new Map([[DID, { token: TOKEN }]]), { encrypted: true });
    store.markDirty('sessions');
    await store.saveNow();
    const raw1 = await fs.readFile(path.join(dir, 'sessions.enc'), 'utf8');
    assert.ok(!raw1.includes(DID));
    assert.ok(!raw1.includes(TOKEN));
    const env1 = JSON.parse(raw1);
    assert.equal(env1.v, 2);
    assert.equal(Buffer.from(env1.iv, 'base64').length, 12);
    store.markDirty('sessions');
    await store.saveNow();
    const env2 = JSON.parse(await fs.readFile(path.join(dir, 'sessions.enc'), 'utf8'));
    assert.notEqual(env1.iv, env2.iv);
    await assert.rejects(fs.stat(path.join(dir, 'sessions.enc.tmp')));
  });
});

test('loads a legacy encrypted file and binds the next save to its store name', async () => {
  await withDir(async (dir) => {
    const key = makeKey();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
    const entries = [[DID, { token: TOKEN }]];
    const data = Buffer.concat([cipher.update(JSON.stringify(entries)), cipher.final()]);
    const file = path.join(dir, 'sessions.enc');
    await fs.writeFile(file, JSON.stringify({
      v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: data.toString('base64'),
    }));
    const logger = stubLogger();
    const store = createStore({ dir, key, logger });
    const sessions = new Map();
    const other = new Map();
    store.register('sessions', sessions, { encrypted: true });
    store.register('other', other, { encrypted: true });
    await store.load();
    assert.deepEqual([...sessions], entries);
    assert.deepEqual(logger.logs.warn, []);
    store.markDirty('sessions');
    await store.saveNow({ strict: true });
    await fs.copyFile(file, path.join(dir, 'other.enc'));
    await store.load();
    assert.deepEqual([...sessions], entries);
    assert.equal(other.size, 0);
    assert.match(logger.logs.warn[0], /Stored "other" could not be read/);
  });
});

test('strict saves reject write failures and leave failed stores queued for retry', async () => {
  await withDir(async (dir) => {
    const logger = stubLogger();
    const store = createStore({ dir, logger });
    store.register('first', new Map([['key', 1]]));
    store.register('second', new Map([['key', 2]]));
    store.markDirty('first');
    store.markDirty('second');
    const first = path.join(dir, 'first.json');
    await fs.mkdir(first);
    assert.equal(await store.saveNow(), false);
    await assert.rejects(store.saveNow({ strict: true }));
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'second.json'), 'utf8')), [['key', 2]]);
    await fs.rmdir(first);
    assert.equal(await store.saveNow({ strict: true }), true);
    assert.deepEqual(JSON.parse(await fs.readFile(first, 'utf8')), [['key', 1]]);
  });
});

test('strict saves tolerate unsupported directory sync and still report real I/O failures', async (t) => {
  await withDir(async (dir) => {
    const store = createStore({ dir, logger: stubLogger() });
    const entries = new Map([['key', 1]]);
    store.register('entries', entries);
    const fsError = (code) => Object.assign(new Error(code), { code });
    let openError = 'EISDIR';
    let syncError = 'EPERM';
    let closes = 0;
    t.mock.method(fs, 'open', async (target) => {
      assert.equal(target, dir);
      if (openError) throw fsError(openError);
      return {
        async sync() { if (syncError) throw fsError(syncError); },
        async close() { closes++; },
      };
    });

    store.markDirty('entries');
    assert.equal(await store.saveNow({ strict: true }), true);
    openError = undefined;
    store.markDirty('entries');
    assert.equal(await store.saveNow({ strict: true }), true);
    assert.equal(closes, 1);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'entries.json'), 'utf8')), [...entries]);

    syncError = 'EIO';
    store.markDirty('entries');
    await assert.rejects(store.saveNow({ strict: true }), { code: 'EIO' });
    assert.equal(closes, 2);

    t.mock.method(fs, 'writeFile', async () => { throw fsError('EPERM'); });
    await assert.rejects(store.saveNow({ strict: true }), { code: 'EPERM' });
    assert.equal(closes, 2);
  });
});

test('sweeping an expired entry marks an otherwise clean store for saving', async () => {
  await withDir(async (dir) => {
    const store = createStore({ dir, logger: stubLogger() });
    const entries = new Map([['older', 10], ['recent', 20]]);
    let cutoff = 0;
    store.register('entries', entries, { shouldPrune: (value) => value < cutoff });
    store.markDirty('entries');
    await store.saveNow();

    cutoff = 15;
    await store.saveNow();
    assert.deepEqual([...entries], [['recent', 20]]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'entries.json'), 'utf8')), [...entries]);
  });
});

test('wrong key yields empty map, one warning, and keeps the file', async () => {
  await withDir(async (dir) => {
    const a = createStore({ dir, key: makeKey(), logger: stubLogger() });
    a.register('sessions', new Map([[DID, { token: TOKEN }]]), { encrypted: true });
    a.markDirty('sessions');
    await a.saveNow();

    const logger = stubLogger();
    const b = createStore({ dir, key: makeKey(), logger });
    const m = new Map();
    b.register('sessions', m, { encrypted: true });
    await b.load();
    assert.equal(m.size, 0);
    assert.equal(logger.logs.warn.length, 1);
    assert.match(logger.logs.warn[0], /sessions/);
    assert.ok(!logger.logs.warn[0].includes(DID));
    await fs.stat(path.join(dir, 'sessions.enc'));
  });
});

test('missing or invalid key refuses to register encrypted stores and logs it once', async () => {
  await withDir(async (dir) => {
    for (const key of [undefined, 'not-32-bytes']) {
      const logger = stubLogger();
      const store = createStore({ dir, key, logger });
      const m = new Map([[DID, { token: TOKEN }]]);
      store.register('sessions', m, { encrypted: true });
      store.register('other', new Map(), { encrypted: true });
      store.markDirty('sessions');
      await store.saveNow();
      await store.load();
      assert.equal(m.get(DID).token, TOKEN);
      assert.equal(logger.logs.warn.length, 1);
      assert.deepEqual(await fs.readdir(dir), []);
    }
  });
});

test('corrupt plain JSON leaves map empty with one warning', async () => {
  await withDir(async (dir) => {
    await fs.writeFile(path.join(dir, 'index.json'), '{not json');
    const logger = stubLogger();
    const store = createStore({ dir, key: makeKey(), logger });
    const m = new Map();
    store.register('index', m);
    await store.load();
    assert.equal(m.size, 0);
    assert.equal(logger.logs.warn.length, 1);
  });
});

test('only dirty stores are written', async () => {
  await withDir(async (dir) => {
    const store = createStore({ dir, key: makeKey(), logger: stubLogger() });
    store.register('a', new Map([['k', 1]]));
    store.register('b', new Map([['k', 2]]));
    store.markDirty('a');
    await store.saveNow();
    assert.deepEqual((await fs.readdir(dir)).sort(), ['a.json']);
  });
});

test('start installs one unrefed auto-save timer that writes, and stop clears it', { timeout: 2000 }, async (t) => {
  await withDir(async (dir) => {
    const store = createStore({ dir, logger: stubLogger() });
    const m = new Map([['key', 1]]);
    store.register('index', m);
    store.markDirty('index');
    const saved = Promise.withResolvers();
    const rename = fs.rename;
    t.mock.method(fs, 'rename', async (...args) => {
      await rename(...args);
      saved.resolve();
    });
    const handle = { unref: t.mock.fn() };
    const setInterval = t.mock.method(globalThis, 'setInterval', () => handle);
    const clearInterval = t.mock.method(globalThis, 'clearInterval', () => {});
    try {
      store.start();
      store.start();
      assert.equal(setInterval.mock.callCount(), 1);
      assert.equal(handle.unref.mock.callCount(), 1);
      const [tick, interval] = setInterval.mock.calls[0].arguments;
      assert.equal(interval, 30_000);
      tick();
      await saved.promise;
      await store.saveNow();
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'index.json'), 'utf8')), [['key', 1]]);
    } finally {
      store.stop();
    }
    assert.deepEqual(clearInterval.mock.calls.map(({ arguments: args }) => args), [[handle]]);
  });
});

test('missing key with an existing .enc file logs that stored data was dropped', async () => {
  await withDir(async (dir) => {
    const a = createStore({ dir, key: makeKey(), logger: stubLogger() });
    a.register('sessions', new Map([[DID, { token: TOKEN }]]), { encrypted: true });
    a.markDirty('sessions');
    await a.saveNow();

    const logger = stubLogger();
    const b = createStore({ dir, key: undefined, logger });
    b.register('sessions', new Map(), { encrypted: true });
    await b.load();
    const dropped = logger.logs.warn.filter((w) => /dropped/.test(w) && /sign in again/.test(w));
    assert.equal(dropped.length, 1);
    assert.match(dropped[0], /sessions/);
    assert.ok(!logger.logs.warn.join(' ').includes(DID));
    await fs.stat(path.join(dir, 'sessions.enc'));
  });
});

test('decrypt failure logs dropped and sign in again', async () => {
  await withDir(async (dir) => {
    const a = createStore({ dir, key: makeKey(), logger: stubLogger() });
    a.register('sessions', new Map([[DID, { token: TOKEN }]]), { encrypted: true });
    a.markDirty('sessions');
    await a.saveNow();
    const logger = stubLogger();
    const b = createStore({ dir, key: makeKey(), logger });
    b.register('sessions', new Map(), { encrypted: true });
    await b.load();
    assert.equal(logger.logs.warn.length, 1);
    assert.match(logger.logs.warn[0], /dropped.*sign in again/);
  });
});

test('truncated auth tag is rejected', async () => {
  await withDir(async (dir) => {
    const key = makeKey();
    const a = createStore({ dir, key, logger: stubLogger() });
    a.register('sessions', new Map([[DID, { token: TOKEN }]]), { encrypted: true });
    a.markDirty('sessions');
    await a.saveNow();
    const file = path.join(dir, 'sessions.enc');
    const env = JSON.parse(await fs.readFile(file, 'utf8'));
    env.tag = Buffer.from(env.tag, 'base64').subarray(0, 1).toString('base64');
    await fs.writeFile(file, JSON.stringify(env));
    const b = createStore({ dir, key, logger: stubLogger() });
    const m = new Map();
    b.register('sessions', m, { encrypted: true });
    await b.load();
    assert.equal(m.size, 0);
  });
});

test('saveNow during an in-flight save waits for both writes and keeps latest data', { timeout: 2000 }, async (t) => {
  await withDir(async (dir) => {
    const store = createStore({ dir, key: makeKey(), logger: stubLogger() });
    const m = new Map([['k', 1]]);
    store.register('a', m);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const writeFile = fs.writeFile;
    const snapshots = [];
    t.mock.method(fs, 'mkdir', async () => {});
    t.mock.method(fs, 'writeFile', async (file, bytes, options) => {
      snapshots.push(JSON.parse(bytes));
      if (snapshots.length === 1) {
        started.resolve();
        await release.promise;
      }
      return writeFile(file, bytes, options);
    });
    store.markDirty('a');
    const first = store.saveNow();
    let second;
    try {
      await Promise.race([started.promise, first.then(() => assert.fail('the first save did not attempt a write'))]);
      m.set('k', 2);
      store.markDirty('a');
      second = store.saveNow();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(snapshots, [[['k', 1]]]);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
    }
    assert.deepEqual(snapshots, [[['k', 1]], [['k', 2]]]);
    assert.deepEqual(JSON.parse(await fs.readFile(path.join(dir, 'a.json'), 'utf8')), [['k', 2]]);
    await assert.rejects(fs.stat(path.join(dir, 'a.json.tmp')));
  });
});
