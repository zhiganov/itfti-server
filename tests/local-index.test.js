import { test } from 'node:test';
import assert from 'node:assert/strict';
import { INDEX_ORIGIN, localIndexFetcher } from '../src/index/local-index.js';

// The server answers its own index reads from memory (#95). Fictional data.
const projectIndex = { search: (query) => ({ projects: [{ query }], cursor: null }) };
const contributionIndex = { forHolder: (holder) => (holder.startsWith('did:') ? { contributions: [{ holder }] } : null) };

test('project and contribution reads at the public index are answered from memory', async () => {
  const network = [];
  const fetcher = localIndexFetcher({ projectIndex, contributionIndex }, async (url) => { network.push(url); return new Response('{}'); });
  const projects = await fetcher(`${INDEX_ORIGIN}/api/projects?contributor=did:plc:aaa&limit=5`);
  assert.equal(projects.status, 200);
  // Undefined fields drop out of the JSON, as they do from the public route.
  assert.deepEqual((await projects.json()).projects[0].query, { q: '', limit: '5', contributor: 'did:plc:aaa' });
  const found = await fetcher(`${INDEX_ORIGIN}/api/contributions?holder=did:plc:bbb`);
  assert.deepEqual(await found.json(), { contributions: [{ holder: 'did:plc:bbb' }] });
  const bad = await fetcher(`${INDEX_ORIGIN}/api/contributions?holder=nope`);
  assert.equal(bad.status, 400);
  assert.deepEqual(network, [], 'nothing went to the network');
});

test('other reads go to the network as before', async () => {
  const network = [];
  const fetcher = localIndexFetcher({ projectIndex, contributionIndex }, async (url) => { network.push(url); return new Response('{"ok":true}'); });
  await fetcher(`${INDEX_ORIGIN}/api/supports?project=x`);
  await fetcher('https://pds.example.test/xrpc/com.atproto.repo.listRecords');
  assert.equal(network.length, 2);
  const withoutIndexes = localIndexFetcher({}, async (url) => { network.push(url); return new Response('{}'); });
  await withoutIndexes(`${INDEX_ORIGIN}/api/projects`);
  assert.equal(network.length, 3);
});

test('a repeated name is refused as the public routes refuse it, not answered with the last value', async () => {
  const fetcher = localIndexFetcher({ projectIndex, contributionIndex }, async () => new Response('{}'));
  const twice = await fetcher(`${INDEX_ORIGIN}/api/contributions?holder=did:plc:bbb&holder=did:plc:ccc`);
  assert.equal(twice.status, 400);
  const projects = await fetcher(`${INDEX_ORIGIN}/api/projects?contributor=did:plc:aaa&contributor=did:plc:bbb&q=a&q=b`);
  assert.deepEqual((await projects.json()).projects[0].query, { q: '' });
  // A name like __proto__ is only a name.
  const odd = await fetcher(`${INDEX_ORIGIN}/api/projects?__proto__=x&limit=3`);
  assert.deepEqual((await odd.json()).projects[0].query, { q: '', limit: '3' });
});
