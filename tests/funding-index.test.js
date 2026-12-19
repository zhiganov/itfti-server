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

test('who funds what lists every awarded entry, with amounts only as stated, and filters by funder, year and kind', () => {
  const { fundingIndex } = world();
  const all = fundingIndex.ledger();
  // Rejected, moved, missing and unclaimed-without-evidence entries stay out, as on funder pages.
  assert.equal(all.total, 4);
  assert.deepEqual(all.entries.map((e) => e.programme), ['Open Tools Fund', 'Small Grants', 'With evidence', null]);
  assert.deepEqual(all.entries[0].funder, { host: 'riverside-trust.example', name: 'Riverside Trust', website: 'https://www.riverside-trust.example' });
  assert.equal(all.entries[0].amount, null, 'no amount stated, none shown');
  assert.deepEqual(all.filters, {
    funders: [{ host: 'hillside.example', name: 'Hillside Fund' }, { host: 'riverside-trust.example', name: 'Riverside Trust' }],
    years: [2025, 2024, 2023],
    kinds: ['grant'],
  });
  assert.deepEqual(fundingIndex.ledger({ funder: 'hillside.example' }).entries.map((e) => e.funder.name), ['Hillside Fund']);
  assert.deepEqual(fundingIndex.ledger({ year: '2024' }).entries.map((e) => e.programme), ['Small Grants']);
  assert.deepEqual(fundingIndex.ledger({ kind: 'grant' }).entries.map((e) => e.programme), ['Open Tools Fund']);
  assert.equal(fundingIndex.ledger({ year: 'soon' }).total, 4, 'a malformed filter is ignored');
  const page = fundingIndex.ledger({ limit: '1' });
  assert.equal(page.entries.length, 1);
  assert.equal(fundingIndex.ledger({ limit: '1', cursor: page.cursor }).entries[0].programme, 'Small Grants');
});

test('a stated amount comes through whole; a malformed one doesn’t', () => {
  const projectIndex = createProjectIndex({ store: fakeStore(), suppressed: new Set() });
  projectIndex.upsert({ did: did('a'), handle: 'a.example.test', projects: [{ key: key(0), record: project('Tool Library') }] });
  const index = createFundingIndex({ store: fakeStore(), suppressed: new Set(), projectIndex });
  index.upsert({ did: did('a'), handle: 'a.example.test', entries: [
    { key: key(4), record: funding('a', key(0), { year: 2025, amount: { value: 5000, currency: 'GBP' } }) },
    { key: key(5), record: funding('a', key(0), { year: 2024, amount: { value: 1.5, currency: 'gbp' } }) },
  ] });
  assert.deepEqual(index.rows().map((row) => row.amount), [{ value: 5000, currency: 'GBP' }, null]);
});

test('GET /api/funding answers with CORS open; the downloads carry every row with its record address', async () => {
  const { fundingIndex, projectIndex } = world();
  const profileIndex = createProfileIndex({ store: fakeStore() });
  const server = await listen(createApp({ profileIndex, projectIndex, fundingIndex }));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/funding?kind=grant`);
    assert.equal(res.headers.get('access-control-allow-origin'), '*');
    assert.deepEqual((await res.json()).entries.map((e) => e.programme), ['Open Tools Fund']);
    const json = await fetch(`${base}/api/funding/download.json`);
    assert.match(json.headers.get('content-disposition'), /attachment; filename="itfti-funding.json"/);
    const body = await json.json();
    assert.equal(body.entries.length, 4);
    assert.ok(body.entries.every((e) => e.uri.startsWith('at://') && e.uri.includes('/org.itfti.funding/')));
    const csv = await fetch(`${base}/api/funding/download.csv`);
    assert.match(csv.headers.get('content-type'), /^text\/csv/);
    const lines = (await csv.text()).trim().split('\r\n');
    assert.equal(lines[0], 'funder,funder_website,funder_host,project,project_uri,unclaimed,programme,year,kind,amount,currency,stated_by,stated_by_did,evidence,record_uri');
    assert.equal(lines.length, 5);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('the CSV quotes what needs quoting and defuses spreadsheet formulas', async () => {
  const { fundingCsv } = await import('../src/index/routes.js');
  const row = {
    funder: { name: 'Fund, "Riverside"', website: 'https://r.example', host: 'r.example' },
    project: { name: '=HYPERLINK("x")', uri: 'at://did:plc:a/org.itfti.project/k', unclaimed: false },
    programme: 'Line one\nline two', year: 2025, kind: 'grant', amount: { value: 100, currency: 'EUR' },
    handle: 'a.example.test', did: 'did:plc:a', evidence: null, uri: 'at://did:plc:a/org.itfti.funding/k',
  };
  const [, line] = fundingCsv([row]).split('\r\n');
  assert.ok(line.startsWith('"Fund, ""Riverside""",https://r.example,r.example,"\'=HYPERLINK(""x"")"'));
  assert.ok(line.includes('"Line one\nline two",2025,grant,100,EUR'));
});

test('funding_search lists awarded funding across ItFtI, read-only, with filters', async () => {
  const { buildReadTools } = await import('../src/mcp/tools.js');
  const { fundingIndex } = world();
  const tool = buildReadTools({ identity: {}, profileIndex: createProfileIndex({ store: fakeStore() }), fundingIndex }).find((t) => t.name === 'funding_search');
  assert.equal(tool.annotations.readOnlyHint, true);
  const all = await tool.handler({});
  assert.equal(all.total, 4);
  assert.match(all.note, /Not written by funders/);
  const grants = await tool.handler({ kind: 'grant', year: 2025 });
  assert.deepEqual(grants.entries.map((e) => e.programme), ['Open Tools Fund']);
  assert.match(grants.entries[0].projectUrl, /\/project\//);
});
