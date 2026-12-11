import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkDrift } from '../scripts/check-lexicon-drift.mjs';

async function folder(files) {
  const dir = await mkdtemp(join(tmpdir(), 'lexicon-drift-'));
  for (const [name, json] of Object.entries(files)) await writeFile(join(dir, name), JSON.stringify(json));
  return dir;
}

const profile = { lexicon: 1, id: 'org.itfti.profile', defs: { main: { type: 'record', key: 'literal:self' } } };

test('a matching copy passes', async () => {
  const ours = await folder({ 'org.itfti.profile.json': profile });
  const theirs = await folder({ 'org.itfti.profile.json': profile });
  assert.deepEqual(await checkDrift(ours, theirs), { checked: 1, problems: [] });
});

test('a changed field is reported by its path', async () => {
  const ours = await folder({ 'org.itfti.profile.json': { ...profile, defs: { main: { type: 'record', key: 'tid' } } } });
  const theirs = await folder({ 'org.itfti.profile.json': profile });
  const { problems } = await checkDrift(ours, theirs);
  assert.deepEqual(problems, ['org.itfti.profile: differs at defs.main.key (ours org.itfti.profile.json, theirs org.itfti.profile.json)']);
});
