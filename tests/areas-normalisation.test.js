import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DRAFT_FORMAT, applyProfileDraft, parseProfileDraft } from '../src/rules/draft.js';
import { makeRecord, normaliseArea, validateRecord } from '../src/rules/profile.js';

const profileFields = Object.freeze({ summary: 'Fictional repair work.', areas: '' });

test('normaliseArea uses NFC, collapses whitespace and lowercases without a locale', () => {
  assert.equal(normaliseArea(' \tCAFE\u0301\u00a0\u2003\n REPAIR \r'), 'café repair');
  assert.equal(normaliseArea('I İ'), 'i i\u0307');
  assert.equal(normaliseArea(' \t\n\r\u00a0\u2003 '), '');
  assert.equal(normaliseArea(''), '');
});

test('record writes drop empty tags and keep the first occurrence in input order', () => {
  const fields = { ...profileFields, areas: '  Repair\t Work \nCAFÉ\n\nREPAIR WORK\nCAFE\u0301\n  More  \n \t ' };
  assert.deepEqual(makeRecord(fields).areas, ['repair work', 'café', 'more']);
  assert.equal(Object.hasOwn(makeRecord({ ...profileFields, areas: ' \t\n\u00a0 ' }), 'areas'), false);
});

test('lexicon limits apply to the normalized, deduplicated write list', () => {
  const areas = ['E\u0301'.repeat(80), 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
  const input = [`  ${areas[0]}  `, '', ...areas].join('\n');
  assert.deepEqual(makeRecord({ ...profileFields, areas: input }).areas, ['é'.repeat(80), ...areas.slice(1)]);
  assert.throws(() => makeRecord({ ...profileFields, areas: `${input}\nnine` }), /Check the profile fields:/);
  assert.throws(() => makeRecord({ ...profileFields, areas: 'é'.repeat(81) }), /Check the profile fields:/);

  const family = '👩‍👩‍👧‍👧';
  assert.deepEqual(makeRecord({ ...profileFields, areas: family.repeat(32) }).areas, [family.repeat(32)]);
  assert.throws(() => makeRecord({ ...profileFields, areas: family.repeat(33) }), /Check the profile fields:/);
});

test('record validation keeps legacy areas exactly as published', () => {
  const areas = Object.freeze(['Access to services', 'CAFE\u0301', ' Café ']);
  const record = Object.freeze({ ...makeRecord(profileFields), areas });

  assert.equal(validateRecord(record), record);
  assert.equal(record.areas, areas);
  assert.deepEqual(record.areas, ['Access to services', 'CAFE\u0301', ' Café ']);
});

test('draft items with embedded newlines become single tags without mutating inputs', () => {
  const areas = [' Access \r\n to\t services ', 'ACCESS TO SERVICES', '\n\t', 'J\u030c'];
  const changes = parseProfileDraft(JSON.stringify({ format: DRAFT_FORMAT, changes: { areas } }));
  Object.freeze(changes.areas);
  Object.freeze(changes);

  const fields = applyProfileDraft(profileFields, changes);
  assert.deepEqual(fields.areas.split('\n'), [' Access \r  to\t services ', 'ACCESS TO SERVICES', ' \t', 'J\u030c']);
  assert.deepEqual(makeRecord(fields).areas, ['access to services', 'j\u030c']);
  assert.deepEqual(changes.areas, areas);
  assert.equal(profileFields.areas, '');
});

test('drafts reject a single oversized tag after collapsing its embedded newline', () => {
  const part = 'x'.repeat(40);
  const fields = applyProfileDraft(profileFields, { areas: [`${part}\n${part}`] });
  assert.throws(() => makeRecord(fields), /Check the profile fields:/);
});

test('drafts use the Areas of impact label for an invalid list', () => {
  const draft = { format: DRAFT_FORMAT, changes: { areas: 'Repair' } };
  assert.throws(() => parseProfileDraft(JSON.stringify(draft)), /Areas of impact must be an array of strings/);
});
