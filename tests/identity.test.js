import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord } from '../src/rules/profile.js';
import { cleanDisplayName, createIdentity, guardFetcher, InvalidProfileError, isBlockedAddress } from '../src/atproto/identity.js';
import { did } from './helpers.js';

const ALICE = did('a');
const PDS = 'https://pds.example.test';
const PROFILE_URI = `at://${ALICE}/org.itfti.profile/self`;
const CID = 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const SOURCE = `${PDS}/xrpc/com.atproto.repo.getRecord?repo=${encodeURIComponent(ALICE)}&collection=org.itfti.profile&rkey=self`;

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const ident = (opts) => createIdentity({ lookup: publicLookup, ...opts });

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A fetcher that answers like plc.directory, a PDS and the Bluesky appview.
function fakeFetcher({ record, identityStatus = 200, calls = [], pdsReply } = {}) {
  const fetcher = async (url, init) => {
    calls.push([String(url), init]);
    const u = new URL(url);
    if (u.host === 'plc.directory') {
      return json(200, {
        id: decodeURIComponent(u.pathname.slice(1)),
        alsoKnownAs: ['at://alice.example.test'],
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }],
      });
    }
    if (u.host === 'pds.example.test') {
      if (pdsReply) return pdsReply();
      if (!record) return json(400, { error: 'RecordNotFound' });
      return json(200, { uri: PROFILE_URI, cid: CID, value: record });
    }
    if (u.pathname.endsWith('com.atproto.identity.resolveHandle')) return json(200, { did: ALICE });
    if (u.pathname.endsWith('app.bsky.actor.getProfile')) {
      return identityStatus === 200 ? json(200, { did: ALICE, handle: 'alice.example.test', displayName: '  Alice\nExample ', description: 'Not returned.' }) : json(identityStatus, {});
    }
    return json(404, {});
  };
  return fetcher;
}

const validRecord = () => makeRecord({ summary: 'Fictional repair work.', areas: 'Repair', reports: [] });

test('resolveActor passes a DID through and resolves a handle', async () => {
  const { resolveActor } = ident({ fetcher: fakeFetcher() });
  assert.equal(await resolveActor(ALICE), ALICE);
  assert.equal(await resolveActor('@alice.example.test'), ALICE);
  await assert.rejects(() => resolveActor('not a handle'));
});

test('readProfile returns the validated record with handle and cid', async () => {
  const record = validRecord();
  const calls = [];
  const { readProfile } = ident({ fetcher: fakeFetcher({ record, calls }) });
  const found = await readProfile(ALICE);
  assert.equal(found.did, ALICE);
  assert.equal(found.handle, 'alice.example.test');
  assert.equal(found.displayName, 'Alice Example');
  assert.equal('description' in found, false);
  assert.equal(found.cid, CID);
  assert.equal(found.record.summary, 'Fictional repair work.');
  assert.equal(found.source, SOURCE);
  const [url, { dispatcher, ...options }] = calls[1];
  assert.equal(url, SOURCE);
  assert.equal(typeof dispatcher?.dispatch, 'function');
  assert.deepEqual(options, { cache: 'no-store', credentials: 'omit', redirect: 'error' });
});

for (const status of [400, 404]) {
  test(`readProfile returns null on a ${status} RecordNotFound`, async () => {
    const { readProfile } = ident({ fetcher: fakeFetcher({ pdsReply: () => json(status, { error: 'RecordNotFound' }) }) });
    assert.equal(await readProfile(ALICE), null);
  });
}

test('a missing Bluesky profile falls back to the DID as the handle', async () => {
  const { readProfile } = ident({ fetcher: fakeFetcher({ record: validRecord(), identityStatus: 400 }) });
  const found = await readProfile(ALICE);
  assert.equal(found.handle, ALICE);
  assert.equal(found.displayName, '');
  assert.equal(found.record.summary, 'Fictional repair work.');
});

test('cleanDisplayName keeps a name, flattens control characters and drops anything else', () => {
  assert.equal(cleanDisplayName('Alice Example'), 'Alice Example');
  assert.equal(cleanDisplayName(' Alice\tExample\u0000 '), 'Alice Example');
  assert.equal(cleanDisplayName(undefined), '');
  assert.equal(cleanDisplayName(42), '');
  assert.equal(cleanDisplayName('a'.repeat(640)), 'a'.repeat(640));
  assert.equal(cleanDisplayName('a'.repeat(641)), '');
});

test('a canonical PDS reply with a valid CID and an invalid profile raises InvalidProfileError', async () => {
  const bad = { ...validRecord(), summary: 42 };
  const { readProfile, readTarget } = ident({ fetcher: fakeFetcher({ record: bad }) });
  const expected = new InvalidProfileError();
  assert.equal(expected.name, 'InvalidProfileError');
  assert.equal(expected.message, 'The published impact profile is invalid.');
  assert.equal(expected.cause, undefined);
  const isInvalid = (err) => err instanceof InvalidProfileError &&
    err.name === expected.name && err.message === expected.message && err.cause instanceof Error;
  await assert.rejects(() => readProfile(ALICE), isInvalid);
  await assert.rejects(() => readTarget(ALICE), isInvalid);
});

const isOrdinaryError = (err) => err instanceof Error && !(err instanceof InvalidProfileError);

for (const [label, pdsReply] of [
  ['network failure', () => { throw new Error('fictional network failure'); }],
  ['HTTP failure', () => json(500, { uri: PROFILE_URI, cid: CID, value: {} })],
  ['HTTP 404 without RecordNotFound', () => json(404, {})],
  ['invalid JSON', () => new Response('not json', { status: 200 })],
  ['wrong URI', () => json(200, { uri: `${PROFILE_URI}-other`, cid: CID, value: {} })],
  ['malformed CID with invalid record', () => json(200, { uri: PROFILE_URI, cid: 'bafy-cid', value: {} })],
  ['malformed CID with valid record', () => json(200, { uri: PROFILE_URI, cid: 'bafy', value: validRecord() })],
  ['missing value', () => json(200, { uri: PROFILE_URI, cid: CID })],
]) {
  test(`readProfile reports an ordinary read error on ${label}`, async () => {
    const { readProfile } = ident({ fetcher: fakeFetcher({ pdsReply }) });
    await assert.rejects(() => readProfile(ALICE), isOrdinaryError);
  });
}

test('a mismatched DID document is an ordinary read error before any PDS lookup', async () => {
  const { readProfile } = ident({
    fetcher: async (url) => {
      assert.equal(new URL(url).origin, 'https://plc.directory');
      return json(200, { id: did('b') });
    },
  });
  await assert.rejects(() => readProfile(ALICE), (err) => isOrdinaryError(err) && /could not be verified/.test(err.message));
});

test('guard: refuses http, IP literals and hosts resolving to private addresses', async () => {
  const seen = [];
  const base = async (url, init) => { seen.push([String(url), init]); return json(200, {}); };
  const lookups = { 'ok.example.test': ['93.184.216.34'], 'local.example.test': ['127.0.0.1'], 'mixed.example.test': ['93.184.216.34', '10.0.0.5'] };
  const lookup = async (host) => (lookups[host] || []).map((address) => ({ address, family: 4 }));
  const guarded = guardFetcher(base, lookup);
  await assert.rejects(() => guarded('http://ok.example.test/x'), /https/);
  await assert.rejects(() => guarded('https://192.168.1.10/x'), /IP number/);
  await assert.rejects(() => guarded('https://[::1]/x'), /IP number/);
  await assert.rejects(() => guarded('https://local.example.test/x'), /public server/);
  await assert.rejects(() => guarded('https://mixed.example.test/x'), /public server/);
  await assert.rejects(() => guarded('https://unknown.example.test/x'), /public server/);
  assert.equal(seen.length, 0, 'nothing reached the network');
  await guarded('https://ok.example.test/x', { redirect: 'follow', cache: 'no-store' });
  assert.equal(seen.length, 1);
  assert.equal(seen[0][1].redirect, 'error', 'redirects are never followed');
  assert.equal(seen[0][1].cache, 'no-store');
});

test('guard: a redirect makes the read fail', async () => {
  const redirecting = async (url, init) => {
    if (init.redirect === 'error') throw new TypeError('fetch failed: unexpected redirect');
    return json(200, {});
  };
  const { readProfile } = ident({ fetcher: redirecting });
  await assert.rejects(() => readProfile(ALICE), /redirect/);
});

test('guard: the connection resolves only to checked addresses and keeps the HTTPS hostname', async () => {
  const checked = [{ address: '93.184.216.34', family: 4 }, { address: '2606:2800::1', family: 6 }];
  const host = 'checked.example.test';
  let lookups = 0;
  let closed = false;
  let connectionLookup;
  const agent = { async close() { closed = true; } };
  const got = guardFetcher(async (input, init) => {
    assert.equal(new URL(input).hostname, host);
    assert.equal(init.dispatcher, agent);
    connectionLookup(host, { all: true }, (err, answers) => {
      assert.ifError(err);
      assert.deepEqual(answers, checked);
    });
    connectionLookup(host, { family: 6 }, (err, address, family) => {
      assert.ifError(err);
      assert.equal(address, checked[1].address);
      assert.equal(family, 6);
    });
    connectionLookup('another.example.test', { all: true }, (err) => assert.ok(err));
    return json(200, {});
  }, async (hostname) => {
    assert.equal(hostname, host);
    lookups++;
    return checked;
  }, ({ connect }) => {
    connectionLookup = connect.lookup;
    return agent;
  });
  await got(`https://${host}/record`);
  assert.equal(lookups, 1);
  assert.equal(closed, true);
});

test('guard: a did:web document on a private host is refused end to end', async () => {
  const calls = [];
  const { readProfile } = createIdentity({
    fetcher: async (u) => { calls.push(u); return json(200, {}); },
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  await assert.rejects(() => readProfile('did:web:internal.example.test'));
  assert.equal(calls.length, 0);
});

test('isBlockedAddress rejects private and special address ranges', () => {
  for (const a of [
    '0.0.0.1', '10.1.2.3', '127.0.0.1', '100.64.0.1', '100.127.255.255', '169.254.169.254',
    '172.16.0.1', '172.31.9.9', '192.168.0.1', '198.18.0.0', '198.19.255.255',
    '::', '::1', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '0:0:0:0:0:ffff:7f00:1',
    '::192.0.2.1', '0:0:0:0:0:0:c000:201', '0064:ff9b:0:0:0:0:c000:201', '64:ff9b::', '2002:c000:0201::1',
    '64:ff9b:1::', '0064:FF9B:0001:0000:0000:0000:c000:201',
    '::ffff:0:192.0.2.1', '0:0:0:0:ffff:0:0:0',
  ]) {
    assert.equal(isBlockedAddress(a), true, a);
  }
  for (const a of ['93.184.216.34', '100.63.0.1', '172.32.0.1', '198.20.0.1', '::ffff:93.184.216.34', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

test('readTarget names the account server even when there is no record', async () => {
  const id = ident({ fetcher: fakeFetcher({}) });
  assert.deepEqual(await id.readTarget(ALICE), { record: null, cid: null, source: SOURCE });
});

test('readTarget returns the record, CID and source without looking up the handle', async () => {
  const record = validRecord();
  const calls = [];
  const id = ident({ fetcher: fakeFetcher({ record, calls }) });
  assert.deepEqual(await id.readTarget(ALICE), { record, cid: CID, source: SOURCE });
  assert.equal(calls.length, 2);
});
