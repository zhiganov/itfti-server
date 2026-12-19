// Vendors the ItF profile and project rules from zhiganov/itfti-website.
// Usage: node scripts/sync-rules.mjs <commit>
import { createHash } from 'node:crypto';
import { cp, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'zhiganov/itfti-website';
const FILES = [
  ['app/src/profile.js', 'src/rules/profile.js'],
  ['app/src/config.js', 'src/rules/config.js'],
  ['app/src/draft.js', 'src/rules/draft.js'],
  ['app/src/moderation.js', 'src/rules/moderation.js'],
  ['app/src/api.js', 'src/rules/api.js'],
  ['app/src/transport.js', 'src/rules/transport.js'],
  ['app/lexicons/org.itfti.profile.json', 'src/lexicons/org.itfti.profile.json'],
  ['app/src/account-names.js', 'src/rules/account-names.js'],
  ['app/src/account-search.js', 'src/rules/account-search.js'],
  ['app/src/addresses.js', 'src/rules/addresses.js'],
  ['app/src/dom.js', 'src/rules/dom.js'],
  ['app/src/projects.js', 'src/rules/projects.js'],
  ['app/src/guilds.js', 'src/rules/guilds.js'],
  ['app/src/project-ref.js', 'src/rules/project-ref.js'],
  ['app/lexicons/org.itfti.group.json', 'src/lexicons/org.itfti.group.json'],
  ['app/lexicons/org.itfti.supports.json', 'src/lexicons/org.itfti.supports.json'],
  ['app/src/project-draft.js', 'src/rules/project-draft.js'],
  ['app/src/toc-mermaid.mjs', 'src/rules/toc-mermaid.mjs'],
  ['app/lexicons/org.itfti.project.json', 'src/lexicons/org.itfti.project.json'],
  ['app/lexicons/org.itfti.theoryOfChange.json', 'src/lexicons/org.itfti.theoryOfChange.json'],
  ['app/lexicons/org.itfti.defs.json', 'src/lexicons/org.itfti.defs.json'],
  ['app/lexicons/com.atproto.repo.strongRef.json', 'src/lexicons/com.atproto.repo.strongRef.json'],
  ['app/lexicons/org.itfti.funding.json', 'src/lexicons/org.itfti.funding.json'],
  ['app/lexicons/org.itfti.contribution.json', 'src/lexicons/org.itfti.contribution.json'],
  ['app/src/handovers.js', 'src/rules/handovers.js'],
  ['app/src/contributions.js', 'src/rules/contributions.js'],
  ['app/src/notification-events.js', 'src/rules/notification-events.js'],
];

const commit = process.argv[2];
if (!/^[0-9a-f]{40}$/.test(commit || '')) {
  console.error('Usage: node scripts/sync-rules.mjs <40-char commit sha>');
  process.exit(1);
}

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const lock = resolve(root, 'src/.sync-rules-lock');
await mkdir(lock);
let staging;
let keepBackup = false;
try {
  staging = await mkdtemp(resolve(root, 'src/.sync-rules-'));
  const directories = ['src/rules', 'src/lexicons'];
  for (const dir of directories) {
    await cp(resolve(root, dir), resolve(staging, dir), { recursive: true, verbatimSymlinks: true });
  }
  const files = [];
  for (const [upstream, local] of FILES) {
    const url = `https://raw.githubusercontent.com/${REPO}/${commit}/${upstream}`;
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url} -> ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    await writeFile(resolve(staging, local), bytes);
    files.push({ upstream, local, sha256: createHash('sha256').update(bytes).digest('hex') });
  }
  const source = { repo: REPO, commit, files };
  await writeFile(resolve(staging, 'src/rules/SOURCE.json'), JSON.stringify(source, null, 2) + '\n');

  const backedUp = [];
  const installed = [];
  try {
    for (const dir of directories) {
      await rename(resolve(root, dir), resolve(staging, `${dir}.previous`));
      backedUp.push(dir);
    }
    for (const dir of directories) {
      await rename(resolve(staging, dir), resolve(root, dir));
      installed.push(dir);
    }
  } catch (error) {
    try {
      for (const dir of installed.reverse()) await rename(resolve(root, dir), resolve(staging, dir));
      for (const dir of backedUp.reverse()) await rename(resolve(staging, `${dir}.previous`), resolve(root, dir));
    } catch (restoreError) {
      keepBackup = true;
      throw new AggregateError([error, restoreError], `Could not restore the previous rules. Backups are in ${staging}.`);
    }
    throw error;
  }
  for (const { upstream, local } of files) console.log(`${upstream} -> ${local}`);
} finally {
  if (staging && !keepBackup) await rm(staging, { recursive: true, force: true });
  if (!keepBackup) await rm(lock, { recursive: true, force: true });
}
