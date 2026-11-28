import { test } from 'node:test';
import assert from 'node:assert/strict';
import { makeRecord } from '../src/rules/profile.js';
import { createIdentity } from '../src/atproto/identity.js';
import { did } from './helpers.js';

const ALICE = did('a');
const PDS = 'https://pds.example.test';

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
  const { resolveActor } = createIdentity({ fetcher: fakeFetcher() });
  assert.equal(await resolveActor(ALICE), ALICE);
  assert.equal(await resolveActor('@alice.example.test'), ALICE);
  await assert.rejects(() => resolveActor('not a handle'));
});

test('readProfile returns the validated record with handle and cid', async () => {
  const record = validRecord();
  const { readProfile } = createIdentity({ fetcher: fakeFetcher({ record }) });
  const found = await readProfile(ALICE);
  assert.equal(found.did, ALICE);
  assert.equal(found.handle, 'alice.example.test');
  assert.equal(found.cid, 'bafy-cid');
  assert.equal(found.record.summary, 'Fictional repair work.');
  assert.match(found.source, /^https:\/\/pds\.example\.test\/xrpc\/com\.atproto\.repo\.getRecord/);
});

test('readProfile returns null when the account has no record', async () => {
  const { readProfile } = createIdentity({ fetcher: fakeFetcher({ record: null }) });
  assert.equal(await readProfile(ALICE), null);
});

test('a missing Bluesky profile falls back to the DID as the handle', async () => {
  const { readProfile } = createIdentity({ fetcher: fakeFetcher({ record: validRecord(), identityStatus: 400 }) });
  const found = await readProfile(ALICE);
  assert.equal(found.handle, ALICE);
  assert.equal(found.record.summary, 'Fictional repair work.');
});

test('an invalid record is rejected, not indexed', async () => {
  const bad = { ...validRecord(), summary: 42 };
  const { readProfile } = createIdentity({ fetcher: fakeFetcher({ record: bad }) });
  await assert.rejects(() => readProfile(ALICE));
});
