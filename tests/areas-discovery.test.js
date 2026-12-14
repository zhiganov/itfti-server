import { test } from 'node:test';
import assert from 'node:assert/strict';
import { get } from 'node:http';
import { createApp } from '../src/index.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { did, entry, fakeMcpAuth, fakeStore, listen, SIGNED_IN_MCP_HEADERS, stubLogger } from './helpers.js';

function fixture() {
  const store = fakeStore();
  const suppressed = new Set();
  const index = createProfileIndex({ store, suppressed });
  index.upsert(entry('a', {
    summary: 'Repair guides',
    areas: ['Access to services', 'Repair', ' ACCESS  to services ', ''],
    createdAt: '2026-01-03T00:00:00Z',
  }));
  index.upsert(entry('b', {
    summary: 'Repair workshops',
    areas: ['access\tto services', 'Cafe\u0301'],
    createdAt: '2026-01-02T00:00:00Z',
  }));
  index.upsert(entry('c', { summary: 'Repair gardens', areas: ['Garden'] }));
  index.upsert(entry('d', { areas: ['Access to services', 'Hidden-only'] }));
  // Keep the saved entry, as can happen when suppression changes after indexing.
  suppressed.add(did('d'));
  return { index, store, suppressed };
}

async function withServer(fn) {
  const fixtureData = fixture();
  const identity = {
    resolveActor() { throw new Error('Fixture makes no network requests.'); },
    readProfile() { throw new Error('Fixture never reads an account.'); },
  };
  const app = createApp({
    profileIndex: fixtureData.index, identity, suppressed: fixtureData.suppressed, auth: fakeMcpAuth(),
    publicBaseUrl: 'https://mcp.example.test', logger: stubLogger(),
  });
  const server = await listen(app);
  try {
    await fn(`http://127.0.0.1:${server.address().port}`, fixtureData);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// Native HTTP keeps the conditional headers as given. Node fetch adds no-cache.
function conditionalGet(url, etag) {
  return new Promise((resolve, reject) => {
    get(url, { headers: { 'if-none-match': etag } }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => resolve({
        status: response.statusCode, headers: response.headers, body: Buffer.concat(chunks).toString(),
      }));
    }).on('error', reject);
  });
}

test('area matches old typed tags exactly without changing records or the store', () => {
  const { index, store } = fixture();
  const before = structuredClone(index.get(did('a')));
  store.dirty.length = 0;
  assert.deepEqual(index.search({ area: ' ACCESS \n TO SERVICES ' }).profiles.map((p) => p.did), [did('a'), did('b')]);
  assert.deepEqual(index.search({ area: 'access' }).profiles, []);
  assert.deepEqual(index.get(did('a')), before);
  index.listAreas();
  assert.deepEqual(store.dirty, []);
  assert.deepEqual(index.get(did('a')).record.areas, ['Access to services', 'Repair', ' ACCESS  to services ', '']);
});

test('area combines with text, limit and cursor after filtering', () => {
  const { index } = fixture();
  const first = index.search({ area: 'access to services', q: 'REPAIR', limit: 1 });
  assert.deepEqual(first.profiles.map((p) => p.did), [did('a')]);
  assert.ok(first.cursor);
  const second = index.search({ area: ' ACCESS  to services ', q: 'repair', limit: 1, cursor: first.cursor });
  assert.deepEqual(second.profiles.map((p) => p.did), [did('b')]);
  assert.equal(second.cursor, null);
  assert.deepEqual(index.search({ area: 'access to services', q: 'gardens' }).profiles, []);
});

test('both exact area filters and area text searches use NFC and whitespace normalization', () => {
  const { index } = fixture();
  assert.deepEqual(index.search({ area: 'CAFÉ' }).profiles.map((p) => p.did), [did('b')]);
  assert.deepEqual(index.search({ q: 'CAFÉ' }).profiles.map((p) => p.did), [did('b')]);
  assert.deepEqual(index.search({ q: ' ACCESS   TO SERVICES ' }).profiles.map((p) => p.did), [did('a'), did('b')]);
  assert.equal(index.search({ area: ' \n\t' }).profiles.length, 3);
});

test('tag counts are per profile, normalize duplicates and exclude suppressed entries', () => {
  const { index, suppressed } = fixture();
  assert.deepEqual(index.listAreas(), [
    { area: 'access to services', count: 2 },
    { area: 'café', count: 1 },
    { area: 'garden', count: 1 },
    { area: 'repair', count: 1 },
  ]);
  suppressed.add(did('b'));
  assert.deepEqual(index.listAreas(), [
    { area: 'access to services', count: 1 },
    { area: 'garden', count: 1 },
    { area: 'repair', count: 1 },
  ]);
  index.remove(did('a'));
  assert.deepEqual(index.listAreas(), [{ area: 'garden', count: 1 }]);
});

test('tag list sorts the full counts before applying its 500 tag limit', () => {
  const index = createProfileIndex({ suppressed: new Set() });
  for (let i = 0; i < 501; i++) {
    index.upsert({
      ...entry('a', { areas: [`area-${String(i).padStart(3, '0')}`] }),
      did: `did:web:fixture-${i}.example.test`,
    });
  }
  index.upsert(entry('b', { areas: ['area-500'] }));
  const areas = index.listAreas();
  assert.equal(areas.length, 500);
  assert.deepEqual(areas[0], { area: 'area-500', count: 2 });
  assert.deepEqual(areas[1], { area: 'area-000', count: 1 });
  assert.ok(!areas.some(({ area }) => area === 'area-499'));
  assert.deepEqual(createProfileIndex().listAreas(), []);
});

test('HTTP area filter composes with q and pagination while preserving old tags', async () => {
  await withServer(async (base) => {
    const query = new URLSearchParams({ area: ' ACCESS  to services ', q: 'repair', limit: '1' });
    const first = await (await fetch(`${base}/api/profiles?${query}`)).json();
    assert.deepEqual(first.profiles.map((p) => p.did), [did('a')]);
    assert.equal(first.profiles[0].record.areas[0], 'Access to services');
    query.set('cursor', first.cursor);
    const second = await (await fetch(`${base}/api/profiles?${query}`)).json();
    assert.deepEqual(second.profiles.map((p) => p.did), [did('b')]);
    assert.equal(second.cursor, null);
  });
});

test('/api/areas has the profile API CORS and conditional caching behavior', async () => {
  await withServer(async (base, { suppressed }) => {
    const profiles = await fetch(`${base}/api/profiles`);
    const areas = await fetch(`${base}/api/areas`);
    assert.equal(areas.status, 200);
    assert.equal(areas.headers.get('access-control-allow-origin'), '*');
    assert.equal(areas.headers.get('cache-control'), profiles.headers.get('cache-control'));
    assert.ok(areas.headers.get('etag'));
    assert.ok(profiles.headers.get('etag'));
    const body = await areas.json();
    assert.deepEqual(body.areas, [
      { area: 'access to services', count: 2 },
      { area: 'café', count: 1 },
      { area: 'garden', count: 1 },
      { area: 'repair', count: 1 },
    ]);
    for (const [route, tag] of [['areas', areas.headers.get('etag')], ['profiles', profiles.headers.get('etag')]]) {
      const cached = await conditionalGet(`${base}/api/${route}`, tag);
      assert.equal(cached.status, 304);
      assert.equal(cached.headers['access-control-allow-origin'], '*');
    }
    suppressed.add(did('b'));
    const changed = await conditionalGet(`${base}/api/areas`, areas.headers.get('etag'));
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.etag, areas.headers.get('etag'));
    assert.ok(!JSON.parse(changed.body).areas.some(({ area }) => area === 'café'));
  });
});

test('profile_search advertises area and applies the same filter with q', async () => {
  await withServer(async (base) => {
    const rpc = async (method, params) => {
      const response = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...SIGNED_IN_MCP_HEADERS },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      assert.equal(response.status, 200);
      return response.json();
    };
    const listed = await rpc('tools/list', {});
    const tool = listed.result.tools.find(({ name }) => name === 'profile_search');
    assert.equal(tool.inputSchema.properties.area.type, 'string');
    assert.match(tool.description, /areas of impact/);
    const result = await rpc('tools/call', {
      name: 'profile_search', arguments: { area: ' ACCESS\tTO SERVICES ', q: 'workshops', limit: 1 },
    });
    assert.equal(result.result.isError, undefined);
    const body = JSON.parse(result.result.content[0].text);
    assert.deepEqual(body.profiles.map((p) => p.did), [did('b')]);
    assert.deepEqual(body.profiles[0].areas, ['access\tto services', 'Cafe\u0301']);
    const invalid = await rpc('tools/call', { name: 'profile_search', arguments: { area: 42 } });
    assert.equal(invalid.result.isError, true);
  });
});
