import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { validateRecord, makeRecord } from '../src/rules/profile.js';
import { DRAFT_FORMAT, parseProfileDraft, applyProfileDraft } from '../src/rules/draft.js';
import { fieldsFrom } from '../src/rules/fields.js';

const root = new URL('../', import.meta.url);
const source = JSON.parse(readFileSync(new URL('src/rules/SOURCE.json', root), 'utf8'));

test('vendored files match the SHA-256 recorded in SOURCE.json', () => {
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  assert.equal(source.files.length, 24);
  for (const f of source.files) {
    if (f.commit) assert.match(f.commit, /^[0-9a-f]{40}$/);
    const hash = createHash('sha256').update(readFileSync(fileURLToPath(new URL(f.local, root)))).digest('hex');
    assert.equal(hash, f.sha256, f.local);
  }
});

test('any server-local rule changes retain an upstream hash and a reason', () => {
  for (const file of source.files) {
    if (file.upstreamSha256 === undefined && file.localChanges === undefined) continue;
    assert.match(file.upstreamSha256, /^[0-9a-f]{64}$/);
    assert.equal(typeof file.localChanges, 'string');
    assert.ok(file.localChanges.trim());
    assert.notEqual(file.sha256, file.upstreamSha256);
  }
});

test('the fictional draft example becomes a valid record', () => {
  const text = readFileSync(new URL('tests/fixtures/profile-draft-fictional.json', root), 'utf8');
  const changes = parseProfileDraft(text);
  const fields = applyProfileDraft(fieldsFrom(null), changes);
  const record = makeRecord(fields); // validateRecord throws on invalid input
  assert.equal(validateRecord(record), record);
});

test('support link errors use the upstream wording in drafts and record writes', () => {
  assert.throws(() => parseProfileDraft(JSON.stringify({
    format: DRAFT_FORMAT, changes: { supportProfile: 42 },
  })), { message: 'The support link must be a string.' });
  assert.throws(() => makeRecord({
    summary: 'Fictional repair work.', areas: '', supportProfile: 'http://support.example.test',
  }), { message: 'The support link must start with https://' });
});

test('schema errors name the support link rather than the record field', () => {
  const record = makeRecord({ summary: 'Fictional repair work.', areas: '' });
  assert.throws(() => validateRecord({ ...record, supportProfile: 42 }), (error) => {
    assert.match(error.message, /The support link/);
    assert.doesNotMatch(error.message, /Support profile|Record\/supportProfile/);
    return true;
  });
});

test('fieldsFrom and makeRecord keep reports and links when rebuilding a profile', () => {
  const fields = {
    summary: 'Facilitation and civic tech.',
    areas: 'governance\ncommons',
    supportProfile: 'https://support.example.test/repair',
    badge: 'https://repair.example.test/impact-card',
    reports: [{
      id: 'repair-log', revision: '1', title: 'Fictional repair log',
      url: 'https://repair.example.test/report', statusUrl: 'https://repair.example.test/status',
      provenance: 'self-report', state: 'current',
    }],
  };
  const back = fieldsFrom(makeRecord(fields));
  assert.equal(back.summary, fields.summary);
  assert.equal(back.areas, fields.areas);
  assert.equal(back.supportProfile, fields.supportProfile);
  assert.equal(back.badge, fields.badge);
  assert.deepEqual(back.reports, fields.reports);
  assert.deepEqual(makeRecord(back, null, '2026-01-01T00:00:00Z'), makeRecord(fields, null, '2026-01-01T00:00:00Z'));
});
