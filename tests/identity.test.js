import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord } from '../src/rules/profile.js';
import { createIdentity, guardFetcher, isBlockedAddress } from '../src/atproto/identity.js';
import { did } from './helpers.js';

const ALICE = did('a');
const PDS = 'https://pds.example.test';

const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
const ident = (opts) => createIdentity({ lookup: publicLookup, ...opts });

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

// A fetcher that answers like plc.directory, a PDS and the Bluesky appview.
function fakeFetcher({ record, identityStatus = 200, calls = [] } = {}) {
  const fetcher = async (url) => {
    calls.push(String(url));
    const u = new URL(url);
    if (u.host === 'plc.directory') {
      return json(200, {
        id: decodeURIComponent(u.pathname.slice(1)),
        alsoKnownAs: ['at://alice.example.test'],
        service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: PDS }],
      });
    }
    if (u.host === 'pds.example.test') {
      if (!record) return json(400, { error: 'RecordNotFound' });
      return json(200, { uri: `at://${ALICE}/org.itfti.profile/self`, cid: 'bafy-cid', value: record });
    }
    if (u.pathname.endsWith('com.atproto.identity.resolveHandle')) return json(200, { did: ALICE });
    if (u.pathname.endsWith('app.bsky.actor.getProfile')) {
      return identityStatus === 200 ? json(200, { did: ALICE, handle: 'alice.example.test' }) : json(identityStatus, {});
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
  const { readProfile } = ident({ fetcher: fakeFetcher({ record }) });
  const found = await readProfile(ALICE);
  assert.equal(found.did, ALICE);
  assert.equal(found.handle, 'alice.example.test');
  assert.equal(found.cid, 'bafy-cid');
  assert.equal(found.record.summary, 'Fictional repair work.');
  assert.match(found.source, /^https:\/\/pds\.example\.test\/xrpc\/com\.atproto\.repo\.getRecord/);
});

test('readProfile returns null when the account has no record', async () => {
  const { readProfile } = ident({ fetcher: fakeFetcher({ record: null }) });
  assert.equal(await readProfile(ALICE), null);
});

test('a missing Bluesky profile falls back to the DID as the handle', async () => {
  const { readProfile } = ident({ fetcher: fakeFetcher({ record: validRecord(), identityStatus: 400 }) });
  const found = await readProfile(ALICE);
  assert.equal(found.handle, ALICE);
  assert.equal(found.record.summary, 'Fictional repair work.');
});

test('an invalid record is rejected, not indexed', async () => {
  const bad = { ...validRecord(), summary: 42 };
  const { readProfile } = ident({ fetcher: fakeFetcher({ record: bad }) });
  await assert.rejects(() => readProfile(ALICE));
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

test('guard: a did:web document on a private host is refused end to end', async () => {
  const calls = [];
  const { readProfile } = createIdentity({
    fetcher: async (u) => { calls.push(u); return json(200, {}); },
    lookup: async () => [{ address: '127.0.0.1', family: 4 }],
  });
  await assert.rejects(() => readProfile('did:web:internal.example.test'));
  assert.equal(calls.length, 0);
});

test('isBlockedAddress covers every private range', () => {
  for (const a of ['0.0.0.1', '10.1.2.3', '127.0.0.1', '100.64.0.1', '100.127.255.255', '169.254.169.254', '172.16.0.1', '172.31.9.9', '192.168.0.1', '::', '::1', 'fe80::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:7f00:1']) {
    assert.equal(isBlockedAddress(a), true, a);
  }
  for (const a of ['93.184.216.34', '100.63.0.1', '172.32.0.1', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isBlockedAddress(a), false, a);
  }
});

test('readTarget names the account server even when there is no record', async () => {
  const id = ident({ fetcher: fakeFetcher({}) });
  const t = await id.readTarget(ALICE);
  assert.equal(t.record, null);
  assert.equal(t.cid, null);
  assert.equal(new URL(t.source).origin, PDS);
});
