import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT } from '../src/rules/projects.js';
import { projectWorld, withProjectServer, call, payload, post, DRAFT, KEY, publishedProject, uri } from './project-helpers.js';

test('browser-approved project publishing writes normalized tags without changing the input draft', async () => {
  const world = projectWorld();
  const draft = {
    format: DRAFT.format,
    project: {
      ...DRAFT.project,
      areas: ['Food Sharing', 'food sharing', '  CAFE\u0301\u00a0\t REPAIR ', 'Café repair', '', ' \t\n ', ' Access \n to  services '],
    },
  };
  const original = structuredClone(draft);
  const expected = ['food sharing', 'café repair', 'access to services'];

  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft }));
    assert.deepEqual(draft, original);
    assert.equal(world.writes.length, 0);

    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes.length, 1);
    const [write] = world.writes;
    assert.match(write.path, /createRecord$/);
    assert.equal(write.body.collection, PROJECT);
    assert.deepEqual(write.body.record.areas, expected);
    assert.deepEqual(preview.project.areas, expected);
    assert.deepEqual(world.records.get(uri(PROJECT, write.body.rkey)).value.areas, expected);
    assert.deepEqual(draft, original);
  });
});

test('browser-approved edits write normalized tags and show the original tags in the diff', async () => {
  const world = projectWorld();
  const legacyAreas = ['Food Sharing', ' food sharing '];
  const old = world.seed(PROJECT, KEY, publishedProject({ areas: legacyAreas }));
  const draft = {
    format: DRAFT.format,
    projectUri: old.uri,
    project: { ...DRAFT.project, areas: [' REPAIR\twork ', 'repair work', ' '] },
  };
  const expected = ['repair work'];

  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft }));
    assert.equal(world.writes.length, 0);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes.length, 1);
    const [write] = world.writes;
    assert.match(write.path, /putRecord$/);
    assert.equal(write.body.swapRecord, old.cid);
    assert.deepEqual(write.body.record.areas, expected);
    assert.deepEqual(preview.diff.find(({ field }) => field === 'areas'), {
      field: 'areas', before: legacyAreas, after: expected,
    });
    assert.deepEqual(world.records.get(old.uri).value.areas, expected);
  });
});

test('reading a legacy project for a removal preview preserves its stored tags and CID', async () => {
  const world = projectWorld();
  const record = publishedProject({ areas: ['Food Sharing', ' food sharing ', ' CAFE\u0301 ', ''] });
  const old = world.seed(PROJECT, KEY, record);

  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_unpublish', {
      key: KEY, expectedCid: old.cid, includeTheories: false,
    }));
    assert.deepEqual(preview.project, record);
    assert.deepEqual(preview.deletions, [{ uri: old.uri, cid: old.cid }]);
    assert.equal(world.writes.length, 0);
    assert.deepEqual(world.records.get(old.uri), { uri: old.uri, cid: old.cid, value: record });
  });
});
