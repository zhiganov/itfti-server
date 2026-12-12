import { test } from 'node:test';
import assert from 'node:assert/strict';
import { atRecord, evidenceUrl, recordWebUrl } from '../src/rules/profile.js';
import { CONTRIBUTION, FUNDING, PROJECT, validateProjectRecord } from '../src/rules/projects.js';
import { projectConfirmPage } from '../src/confirm/project-page.js';
import { did } from './helpers.js';
import { publishedProject, uri, KEY } from './project-helpers.js';

const author = did('c');
const post = `at://${author}/app.bsky.feed.post/3lxyzabc2k22a`;
const event = `at://${author}/community.lexicon.calendar.event/3lxyzabc2k22b`;
const pull = `at://${author}/sh.tangled.repo.pull/3lxyzabc2k22c`;
const notFound = 'We couldn’t find that record. Check the link and try again.';

test('evidence links take a web link or the at:// address of a record, by DID', () => {
  assert.equal(evidenceUrl('https://example.org/report'), 'https://example.org/report');
  assert.equal(evidenceUrl(post), post);
  assert.deepEqual(atRecord(pull), { did: author, collection: 'sh.tangled.repo.pull', rkey: '3lxyzabc2k22c' });
  for (const bad of [
    'at://alice.bsky.social/app.bsky.feed.post/3lxyzabc2k22a', // a handle, not a DID
    `at://${author}/app.bsky.feed.post`, // no record key
    `at://${author}`,
    `at://${author}/app.bsky.feed.post/..`,
    `at://${author}/notannsid/3lxyzabc2k22a`,
  ]) assert.throws(() => evidenceUrl(bad), { message: notFound }, bad);
  assert.throws(() => evidenceUrl('javascript:alert(1)', 'Link'), /HTTPS/);
  assert.throws(() => evidenceUrl('http://example.org', 'Link'), /HTTPS/);
});

test('records open on their own site, or in a public record viewer', () => {
  assert.equal(recordWebUrl(post), `https://bsky.app/profile/${author}/post/3lxyzabc2k22a`);
  assert.equal(recordWebUrl(event), `https://smokesignal.events/${author}/3lxyzabc2k22b`);
  assert.equal(recordWebUrl(pull), `https://pdsls.dev/at://${author}/sh.tangled.repo.pull/3lxyzabc2k22c`);
  assert.equal(recordWebUrl('https://example.org'), null);
});

test('reports, funding evidence and contribution links accept records; project links stay web links', () => {
  const report = { id: 'r1', url: post, revision: '1', provenance: 'self-report', state: 'current' };
  assert.ok(validateProjectRecord(PROJECT, publishedProject({ reports: [report] })));
  assert.throws(() => validateProjectRecord(PROJECT, publishedProject({ links: [{ label: 'Post', url: post }] })), /HTTPS/);
  assert.ok(validateProjectRecord(FUNDING, {
    $type: FUNDING, project: uri(PROJECT, KEY), funder: { name: 'Riverside Trust', website: 'https://riverside-trust.example' },
    outcome: 'awarded', evidence: post, createdAt: '2026-01-01T00:00:00Z',
  }));
  assert.ok(validateProjectRecord(CONTRIBUTION, {
    $type: CONTRIBUTION, role: 'Fixed the parser', kind: 'code', status: 'done', links: [pull, 'https://example.org'],
    createdAt: '2026-01-01T00:00:00Z',
  }));
  assert.throws(() => validateProjectRecord(CONTRIBUTION, {
    $type: CONTRIBUTION, role: 'Fixed the parser', kind: 'code', status: 'done', links: ['at://alice.example/app.bsky.feed.post/1'],
    createdAt: '2026-01-01T00:00:00Z',
  }), { message: notFound });
});

test('the approval page links a record report to where it can be read', () => {
  const html = projectConfirmPage({
    id: 'pending-id', action: 'project_publish', handle: 'example.test', pds: 'https://pds.example.test', currentCid: null,
    expiresAt: '2026-12-04T13:20:00.000Z', now: Date.parse('2026-12-04T13:10:00.000Z'),
    candidate: {
      projectKey: 'project-key', projectUri: 'at://did:plc:example/org.itfti.project/project-key', current: null,
      theory: null, theoryKey: null, theories: [], diff: [],
      project: { name: 'Repair library', reports: [{ id: 'r1', title: 'Launch post', url: post, revision: '1', provenance: 'self-report', state: 'current' }] },
    },
  });
  assert.match(html, new RegExp(`href="https://bsky.app/profile/${author}/post/3lxyzabc2k22a"[^>]*>Launch post</a>`));
});
