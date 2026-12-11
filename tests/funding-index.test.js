import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createFundingIndex, funderHost } from '../src/index/fundingIndex.js';
import { createProjectIndex } from '../src/index/projectIndex.js';
import { createProfileIndex } from '../src/index/profileIndex.js';
import { createBackfill } from '../src/index/backfill.js';
import { createProjectEventHandler } from '../src/index/jetstream.js';
import { createApp } from '../src/index.js';
import { did, fakeStore, listen, stubLogger } from './helpers.js';

// Every account, project and funder here is fictional.
const key = (n) => `3mwcj3b6uak2${n}`;
const project = (name, over = {}) => ({ $type: 'org.itfti.project', name, createdAt: '2026-01-01T00:00:00Z', ...over });
const funding = (letter, projectKey, over = {}) => ({
  $type: 'org.itfti.funding', project: `at://${did(letter)}/org.itfti.project/${projectKey}`,
  funder: { name: 'Riverside Trust', website: 'https://www.Riverside-Trust.example/grants' },
  outcome: 'awarded', createdAt: '2026-02-01T00:00:00Z', ...over,
});

function world(suppressed = new Set()) {
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed });
  projectIndex.upsert({ did: did('a'), handle: 'a.example.test', projects: [
    { key: key(0), record: project('Tool Library', { summary: '\n  Lend tools.\nSecond line.', status: 'active' }) },
    { key: key(1), record: project('Old Tool Library', { movedTo: `at://${did('a')}/org.itfti.project/${key(0)}` }) },
  ] });
  projectIndex.upsert({ did: did('b'), handle: 'b.example.test', projects: [{ key: key(0), record: project('Seed Swap', { unclaimed: true }) }] });
  const fundingIndex = createFundingIndex({ store: fakeStore(), suppressed, projectIndex });
  fundingIndex.upsert({ did: did('a'), handle: 'a.example.test', entries: [
    { key: key(4), record: funding('a', key(0), { year: 2024, programme: 'Small Grants' }) },
    { key: key(5), record: funding('a', key(0), { year: 2025, programme: 'Open Tools Fund', kind: 'grant', evidence: 'https://riverside-trust.example/g' }) },
    { key: key(6), record: funding('a', key(0), { outcome: 'rejected' }) },
    { key: key(7), record: funding('a', key(1)) },
    { key: key(8), record: funding('a', key(9)) },
    { key: key(9), record: funding('b', key(0)) },
    { key: 'other', record: funding('a', key(0), { funder: { name: 'Hillside Fund', website: 'https://hillside.example' } }) },
  ] });
  fundingIndex.upsert({ did: did('b'), handle: 'b.example.test', entries: [
    { key: key(4), record: funding('b', key(0), { programme: 'No evidence' }) },
    { key: key(5), record: funding('b', key(0), { programme: 'With evidence', evidence: 'https://riverside-trust.example/s', year: 2023 }) },
  ] });
  return { projectIndex, fundingIndex };
}

test('a funder is its https website host, lowercased, without www', () => {
  assert.equal(funderHost('https://www.Riverside-Trust.example/grants'), 'riverside-trust.example');
  assert.equal(funderHost('http://riverside-trust.example'), '');
  assert.equal(funderHost('not a url'), '');
});

test('a funder lists awarded entries whose project is listed in the same account, newest first', () => {
  const { fundingIndex } = world();
  const found = fundingIndex.byFunder('WWW.riverside-trust.example');
  assert.deepEqual(found.funder, { host: 'riverside-trust.example', name: 'Riverside Trust', website: 'https://www.riverside-trust.example' });
  assert.deepEqual(found.entries.map((e) => e.programme), ['Open Tools Fund', 'Small Grants', 'With evidence']);
  assert.deepEqual(found.entries[0], {
    uri: `at://${did('a')}/org.itfti.funding/${key(5)}`, did: did('a'), handle: 'a.example.test',
    project: { uri: `at://${did('a')}/org.itfti.project/${key(0)}`, key: key(0), name: 'Tool Library', unclaimed: false, summary: 'Lend tools.', status: 'active' },
    outcome: 'awarded', programme: 'Open Tools Fund', year: 2025, kind: 'grant', evidence: 'https://riverside-trust.example/g',
  });
  assert.equal(found.entries[2].project.unclaimed, true, 'an unclaimed page shows only entries with evidence');
  assert.equal(fundingIndex.byFunder('hillside.example').entries.length, 1);
  assert.deepEqual(fundingIndex.byFunder('nobody.example'), { funder: null, entries: [], cursor: null });
});

test('paging, suppression and removal follow the profile and project indexes', () => {
  const suppressed = new Set();
  const { fundingIndex, projectIndex } = world(suppressed);
  const first = fundingIndex.byFunder('riverside-trust.example', { limit: 2 });
  assert.equal(first.entries.length, 2);
  assert.deepEqual(fundingIndex.byFunder('riverside-trust.example', { cursor: first.cursor }).entries.map((e) => e.programme), ['With evidence']);
  suppressed.add(did('b'));
  assert.equal(fundingIndex.byFunder('riverside-trust.example').entries.length, 2);
  suppressed.clear();
  projectIndex.remove(did('a'));
  assert.deepEqual(fundingIndex.byFunder('riverside-trust.example').entries.map((e) => e.programme), ['With evidence']);
  assert.equal(fundingIndex.upsert({ did: did('b'), entries: [{ key: key(4), record: funding('b', key(0), { outcome: 'pending' }) }] }), false);
  assert.ok(!fundingIndex.dids().includes(did('b')), 'no awarded entries left means the account is dropped');
});

test('a funding event re-reads the account, and the re-check lists accounts by the funding collection', async () => {
  const { fundingIndex } = world();
  const handle = createProjectEventHandler({
    projectIndex: fundingIndex, label: 'funding records', logger: stubLogger(), suppressed: new Set(),
    readProjects: async () => null,
  });
  await handle({ did: did('b'), operation: 'delete' });
  assert.ok(!fundingIndex.dids().includes(did('b')));
  const urls = [];
  await createBackfill({
    profileIndex: fundingIndex, relayUrl: 'https://relay.example.test', collection: 'org.itfti.funding', label: 'funding record',
    readProfile: async (d) => ({ did: d, handle: 'a.example.test', entries: [{ key: key(5), record: funding('a', key(0), { programme: 'Fresh' }) }] }),
    fetcher: async (url) => { urls.push(String(url)); return new Response(JSON.stringify({ repos: [{ did: did('a') }] }), { headers: { 'content-type': 'application/json' } }); },
    logger: stubLogger(),
  }).run();
  assert.equal(new URL(urls[0]).searchParams.get('collection'), 'org.itfti.funding');
  assert.deepEqual(fundingIndex.byFunder('riverside-trust.example').entries.map((e) => e.programme), ['Fresh']);
});

test('GET /api/funders/:host answers with CORS open and refuses a malformed host', async () => {
  const { projectIndex, fundingIndex } = world();
  const profileIndex = createProfileIndex({ store: fakeStore(), suppressed: new Set() });
  const server = await listen(createApp({ profileIndex, projectIndex, fundingIndex }));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/funders/riverside-trust.example?limit=1`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    const body = await res.json();
    assert.equal(body.entries.length, 1);
    assert.ok(body.cursor);
    assert.equal((await fetch(`${base}/api/funders/not_a_host`)).status, 400);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the funder name and website come from claimed projects first, then the most common, then the newest', () => {
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  for (const [letter, unclaimed] of [['a', false], ['b', true], ['c', true]]) {
    projectIndex.upsert({ did: did(letter), handle: `${letter}.example.test`, projects: [{ key: key(0), record: project(`P${letter}`, unclaimed ? { unclaimed: true } : {}) }] });
  }
  const index = createFundingIndex({ store: fakeStore(), suppressed: new Set(), projectIndex });
  const named = (letter, name, year, website = 'https://riverside-trust.example') => ({ did: did(letter), handle: `${letter}.example.test`, entries: [
    { key: key(4), record: funding(letter, key(0), { year, evidence: 'https://e.example', funder: { name, website } }) }] });
  index.upsert(named('a', 'Riverside Trust', 2023));
  index.upsert(named('b', 'Riverside Trst', 2025, 'https://www.riverside-trust.example'));
  index.upsert(named('c', 'Riverside Trst', 2024, 'https://www.riverside-trust.example'));
  assert.deepEqual(index.byFunder('riverside-trust.example').funder,
    { host: 'riverside-trust.example', name: 'Riverside Trust', website: 'https://riverside-trust.example' });
});
