#!/usr/bin/env node
// Checks that src/lexicons match the platform's copies in itfti-website,
// which has been their source since 2026-12-11 (itfti-website docs/plans/2026-12-11-platform-home.md).
//
//   node scripts/check-lexicon-drift.mjs                  compares with itfti-website's main branch
//   node scripts/check-lexicon-drift.mjs --source <dir>   compares with a local itfti-website/app/lexicons
//
// Exits 1 on any difference, or when a lexicon has no counterpart in itfti-website.

import { readdir, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const REMOTE = 'https://raw.githubusercontent.com/zhiganov/itfti-website/main/app/lexicons';

async function* jsonFiles(dir) {
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* jsonFiles(path);
    else if (entry.name.endsWith('.json')) yield path;
  }
}

// The server serves published lexicons only, so it never compares against itfti-website's draft/ folder.
export function candidatePaths(id) {
  return [`${id}.json`];
}

export function differences(ours, theirs, path = '') {
  if (JSON.stringify(ours) === JSON.stringify(theirs)) return [];
  const bothObjects = ours && theirs && typeof ours === 'object' && typeof theirs === 'object'
    && Array.isArray(ours) === Array.isArray(theirs);
  if (!bothObjects) return [path || '(root)'];
  const keys = new Set([...Object.keys(ours), ...Object.keys(theirs)]);
  return [...keys].sort().flatMap((key) => differences(ours[key], theirs[key], path ? `${path}.${key}` : key));
}

async function readCounterpart(source, id) {
  for (const candidate of candidatePaths(id)) {
    if (source.startsWith('http')) {
      const response = await fetch(`${source}/${candidate}`);
      if (response.status === 404) continue;
      if (!response.ok) throw new Error(`${source}/${candidate}: HTTP ${response.status}`);
      return { path: candidate, json: await response.json() };
    }
    try {
      return { path: candidate, json: JSON.parse(await readFile(join(source, candidate), 'utf8')) };
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return null;
}

export async function checkDrift(localDir, source) {
  const problems = [];
  let checked = 0;
  for await (const file of jsonFiles(localDir)) {
    const ours = JSON.parse(await readFile(file, 'utf8'));
    const name = relative(localDir, file);
    if (!ours.id) { problems.push(`${name}: no "id" field`); continue; }
    const theirs = await readCounterpart(source, ours.id);
    checked += 1;
    if (!theirs) { problems.push(`${ours.id}: not in itfti-website (looked for ${candidatePaths(ours.id).join(' and ')})`); continue; }
    for (const field of differences(ours, theirs.json)) problems.push(`${ours.id}: differs at ${field} (ours ${name}, theirs ${theirs.path})`);
  }
  return { checked, problems };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const flag = process.argv.indexOf('--source');
  const source = flag > -1 ? process.argv[flag + 1] : REMOTE;
  const { checked, problems } = await checkDrift(join(HERE, '..', 'src', 'lexicons'), source);
  if (checked === 0) { console.error('No lexicons found to check.'); process.exit(1); }
  if (problems.length) {
    console.error(`Lexicon drift against ${source}:`);
    for (const problem of problems) console.error(`  ${problem}`);
    console.error('itfti-website/app/lexicons is the source. Change it there first, then copy it here.');
    process.exit(1);
  }
  console.log(`${checked} lexicons match ${source}.`);
}
