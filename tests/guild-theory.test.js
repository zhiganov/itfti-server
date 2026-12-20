import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { projectWorld, withProjectServer, call, payload, post, DRAFT, OWNER, OTHER, KEY, uri, publishedProject } from './project-helpers.js';

// Every account, guild and theory here is fictional. OWNER, the signed-in
// account, holds the guild (itfti-website#178).
const GROUP = 'org.itfti.group';
const GUILD_URI = `at://${OWNER}/${GROUP}/self`;
const storedGuild = (over = {}) => ({
  $type: GROUP, kind: 'guild', name: 'Fictional Facilitators Guild', summary: 'Keeps a fictional practice library going.',
  createdAt: '2026-01-01T00:00:00.000Z', ...over,
});
const guildTheory = (over = {}) => ({ ...structuredClone(DRAFT.theoryOfChange), title: 'How the fictional guild may help', ...over });
const flywheel = () => ({
  view: 'stated', focus: 'flywheel', title: 'How the fictional library keeps going',
  nodes: [
    { id: 'share', kind: 'activity', label: 'Members share practices' },
    { id: 'use', kind: 'outcome', label: 'More groups use the library' },
  ],
  links: [
    { from: 'share', to: 'use', support: 'not-assessed' },
    { from: 'use', to: 'share', support: 'not-assessed' },
  ],
});
const guildDraft = (theory = guildTheory(), extra = {}) => ({ format: DRAFT.format, guildUri: GUILD_URI, theoryOfChange: theory, ...extra });
const storedTheory = (theory, createdAt, project) => ({ ...theory, $type: THEORY, project, createdAt });
const theoryWrites = (world) => world.writes.filter(({ body }) => body.collection === THEORY);
const error = (response) => response.body.result.isError && response.body.result.content[0].text;
const page = async (base, id) => (await fetch(`${base}/confirm/${id}`, { headers: { 'x-browser-did': OWNER } })).text();

test('a guild draft is prepared for browser approval, writes nothing, then writes one theory pointing at the guild record', async () => {
  // Even with chat approval allowed, a diagram is approved in the browser.
  const w = projectWorld({ textPublishing: true });
  const group = w.seed(GROUP, 'self', storedGuild());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_publish', { draft: guildDraft() }));
    assert.equal(prepared.account.did, OWNER);
    assert.deepEqual(prepared.guild, { uri: GUILD_URI, name: 'Fictional Facilitators Guild', cid: group.cid });
    assert.equal(prepared.theoryKind, 'impact');
    assert.match(prepared.theoryText, /Weekly form workshops/);
    assert.ok(prepared.confirmUrl);
    assert.equal(prepared.approvalId, undefined);
    assert.equal(w.writes.length, 0, 'preparing writes nothing');

    const html = await page(base, prepared.pendingId);
    assert.match(html, /<title>Publish your theory of change<\/title>/);
    assert.match(html, /<p>For the guild <strong>Fictional Facilitators Guild<\/strong>\.<\/p>/);
    assert.match(html, /<h2>This is how it will read on the guild page<\/h2>/);
    assert.match(html, /<h2>Theory of change<\/h2>\n<h3>How the fictional guild may help<\/h3>/);
    assert.doesNotMatch(html, /reconstructed by|project record will stay|For the project/);
    assert.match(html, />Publish theory of change<\/button>/);

    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /View the guild page/);
    const writes = theoryWrites(w);
    assert.equal(w.writes.length, 1);
    assert.equal(writes[0].path, '/xrpc/com.atproto.repo.createRecord');
    assert.deepEqual(writes[0].body.record.project, { uri: GUILD_URI, cid: group.cid });
    assert.equal(writes[0].body.record.view, 'stated');
    const waited = payload(await call(base, 'project_publish_wait', { pendingId: prepared.pendingId }));
    assert.equal(waited.status, 'approved');
    assert.deepEqual(waited.uris, [uri(THEORY, writes[0].body.rkey)]);
    assert.match(waited.publicUrl, /^https:\/\/app\.itfti\.org\/guild\//);
  });
});

test('a flywheel for a guild is headed as the guild page heads it', async () => {
  const w = projectWorld();
  w.seed(GROUP, 'self', storedGuild());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_publish', { draft: guildDraft(flywheel()) }));
    assert.equal(prepared.theoryKind, 'flywheel');
    const html = await page(base, prepared.pendingId);
    assert.match(html, /<h2>Flywheel: how each turn reinforces the next<\/h2>/);
    assert.match(html, /For the guild <strong>Fictional Facilitators Guild<\/strong>/);
  });
});

test('a guild changed between prepare and confirm refuses and writes nothing', async () => {
  const w = projectWorld();
  w.seed(GROUP, 'self', storedGuild());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_publish', { draft: guildDraft() }));
    w.seed(GROUP, 'self', storedGuild({ summary: 'Changed in the app.' }));
    const shown = await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(shown.status, 409);
    assert.match(await shown.text(), /This record changed elsewhere\. Ask your agent to prepare it again\./);
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 409);
    assert.equal(w.writes.length, 0);
  });
});

test('guild drafts are refused when reconstructed, for another account, mixed with project fields, or without a guild', async () => {
  const w = projectWorld();
  await withProjectServer(w, async (base) => {
    assert.match(error(await call(base, 'project_publish', { draft: guildDraft() })), /no guild yet/);
    w.seed(GROUP, 'self', storedGuild());
    w.seed(GROUP, 'self', storedGuild({ name: 'River Guild' }), OTHER);
    assert.match(error(await call(base, 'project_publish', { draft: guildDraft(guildTheory({ view: 'inferred' })) })),
      /A guild page shows only the guild’s own theory of change\. This draft has a reconstructed theory of change\./);
    assert.equal(error(await call(base, 'project_publish', { draft: { ...guildDraft(), guildUri: `at://${OTHER}/${GROUP}/self` } })),
      'The draft must point to the guild in your signed-in account.');
    // A handle for another account is resolved, and refused the same way.
    assert.equal(error(await call(base, 'project_publish', { draft: { ...guildDraft(), guildUri: `at://river-guild.example.test/${GROUP}/self` } })),
      'The draft must point to the guild in your signed-in account.');
    for (const extra of [{ project: DRAFT.project }, { funding: [{ funder: { name: 'Fictional Fund', website: 'https://fund.example.test' }, outcome: 'awarded' }] }, { projectUri: uri(PROJECT, KEY) }]) {
      assert.match(error(await call(base, 'project_publish', { draft: guildDraft(guildTheory(), extra) })), /guildUri is for a guild's theory of change, so leave out/);
    }
    assert.match(error(await call(base, 'project_publish', { draft: { format: DRAFT.format, guildUri: GUILD_URI } })), /so include theoryOfChange/);
    assert.match(error(await call(base, 'project_publish', { draft: { ...guildDraft(), guildUri: `at://${OWNER}/${GROUP}/other` } })), /guildUri must be an at:\/\/ URI/);
    // A project draft can't point at a guild record.
    assert.match(error(await call(base, 'project_publish', { draft: { ...structuredClone(DRAFT), projectUri: GUILD_URI } })), /projectUri must be an at:\/\/ URI/);
    assert.equal(w.writes.length, 0);
  });
});

test('a sign-in without the theory approval is asked to sign in again, and nothing is written', async () => {
  const w = projectWorld({ scope: 'atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.funding repo:org.itfti.group repo:org.itfti.supports' });
  w.seed(GROUP, 'self', storedGuild());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_publish', { draft: guildDraft() }));
    const response = await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(response.status, 401);
    assert.match(await response.text(), /Your guild needs a new approval\. Sign in again, then review it\./);
    assert.equal((await post(base, prepared.pendingId)).status, 401);
    assert.equal(w.writes.length, 0);
  });
});

test('guild_get returns the guild\'s theory and flywheel with earlier versions, for any account, and project_list leaves them out', async () => {
  const w = projectWorld();
  const group = w.seed(GROUP, 'self', storedGuild());
  const ref = { uri: GUILD_URI, cid: group.cid };
  w.seed(THEORY, '3mwcj3b6uak2a', storedTheory(guildTheory({ title: 'Older guild theory' }), '2026-02-01T00:00:00Z', ref));
  w.seed(THEORY, '3mwcj3b6uak2b', storedTheory(guildTheory(), '2026-03-01T00:00:00Z', ref));
  w.seed(THEORY, '3mwcj3b6uak2c', storedTheory(flywheel(), '2026-03-02T00:00:00Z', ref));
  // A project's theory in the same account is not the guild's.
  const project = w.seed(PROJECT, KEY, publishedProject());
  w.seed(THEORY, '3mwcj3b6uak2d', storedTheory(DRAFT.theoryOfChange, '2026-04-01T00:00:00Z', { uri: project.uri, cid: project.cid }));
  await withProjectServer(w, async (base) => {
    for (const args of [{}, { actor: OWNER }]) {
      const found = payload(await call(base, 'guild_get', args, args.actor ? 'other-owner' : 'owner'));
      assert.equal(found.theoryOfChange.key, '3mwcj3b6uak2b');
      assert.equal(found.theoryOfChange.title, 'How the fictional guild may help');
      assert.equal(found.theoryOfChange.focus, 'impact');
      assert.equal(found.theoryOfChange.createdAt, '2026-03-01T00:00:00Z');
      assert.ok(found.theoryOfChange.cid);
      assert.deepEqual(found.theoryOfChange.record.project, ref);
      assert.deepEqual(found.earlierVersions.map(({ key, title, focus }) => [key, title, focus]), [['3mwcj3b6uak2a', 'Older guild theory', 'impact']]);
      assert.equal(found.flywheel.key, '3mwcj3b6uak2c');
      assert.equal(found.flywheel.focus, 'flywheel');
      assert.deepEqual(found.earlierFlywheels, []);
    }
    const listed = payload(await call(base, 'project_list'));
    assert.deepEqual(listed.projects.map(({ key }) => key), [KEY]);
    assert.deepEqual(listed.projects[0].theories.map(({ key }) => key), ['3mwcj3b6uak2d']);
  });
});

test('guild_get returns no theories for an account without a guild', async () => {
  const w = projectWorld();
  await withProjectServer(w, async (base) => {
    const found = payload(await call(base, 'guild_get'));
    assert.equal(found.guild, null);
    assert.equal(found.theoryOfChange, null);
    assert.equal(found.flywheel, null);
    assert.deepEqual(found.earlierVersions, []);
  });
});

test('theory_unpublish removes a guild theory version, in the browser or in chat', async () => {
  const w = projectWorld();
  const group = w.seed(GROUP, 'self', storedGuild());
  const ref = { uri: GUILD_URI, cid: group.cid };
  const first = w.seed(THEORY, '3mwcj3b6uak2a', storedTheory(guildTheory(), '2026-02-01T00:00:00Z', ref));
  const second = w.seed(THEORY, '3mwcj3b6uak2b', storedTheory(flywheel(), '2026-03-01T00:00:00Z', ref));
  await withProjectServer(w, async (base) => {
    assert.match(error(await call(base, 'theory_unpublish', { key: '3mwcj3b6uak2a', expectedCid: 'bafyold' })), /changed elsewhere/);
    const prepared = payload(await call(base, 'theory_unpublish', { key: '3mwcj3b6uak2a', expectedCid: first.cid }));
    assert.deepEqual(prepared.guild, { uri: GUILD_URI, name: 'Fictional Facilitators Guild' });
    assert.deepEqual(prepared.deletions, [{ uri: first.uri, cid: first.cid }]);
    assert.ok(prepared.confirmUrl);
    assert.equal(w.writes.length, 0);
    const html = await page(base, prepared.pendingId);
    assert.match(html, /<title>Remove your theory of change<\/title>/);
    assert.match(html, /For the guild <strong>Fictional Facilitators Guild<\/strong>/);
    assert.match(html, /<h2>Theories of change to remove<\/h2>/);
    assert.match(html, /How the fictional guild may help/);
    assert.doesNotMatch(html, /project record/);
    assert.match(html, />Remove theory of change<\/button>/);
    assert.equal((await post(base, prepared.pendingId)).status, 200);
    assert.equal(w.writes.length, 1);
    assert.equal(w.writes[0].path, '/xrpc/com.atproto.repo.deleteRecord');
    assert.equal(w.writes[0].body.swapRecord, first.cid);
    assert.equal(w.records.has(first.uri), false);

    // With the text grant, a removal can be approved in chat.
    w.state.textPublishing = true;
    const text = payload(await call(base, 'theory_unpublish', { key: '3mwcj3b6uak2b', expectedCid: second.cid }));
    assert.deepEqual(text.deletions, [{ uri: second.uri, cid: second.cid, title: 'How the fictional library keeps going' }]);
    assert.ok(text.approvalId);
    const done = payload(await call(base, 'project_confirm', { approvalId: text.approvalId }));
    assert.equal(done.status, 'approved');
    assert.deepEqual(done.uris, [second.uri]);
    assert.equal(w.records.has(second.uri), false);
  });
});

test('a theory in this account that names another account’s guild can be removed', async () => {
  // Neither the app nor the connector writes one; another client could.
  const w = projectWorld();
  const otherGuild = `at://${OTHER}/${GROUP}/self`;
  // Any well-formed CID will do for the other guild's version.
  const { cid } = w.seed(GROUP, 'self', storedGuild());
  const stray = w.seed(THEORY, '3mwcj3b6uak2c', storedTheory(guildTheory({ title: 'About someone else’s guild' }), '2026-02-01T00:00:00Z', { uri: otherGuild, cid }));
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'theory_unpublish', { key: '3mwcj3b6uak2c', expectedCid: stray.cid }));
    assert.equal(prepared.guild.uri, otherGuild);
    assert.ok(prepared.guild.name);
    assert.deepEqual(prepared.deletions, [{ uri: stray.uri, cid: stray.cid }]);
    assert.equal(w.writes.length, 0);
    const html = await page(base, prepared.pendingId);
    assert.match(html, /About someone else’s guild/);
    assert.equal((await post(base, prepared.pendingId)).status, 200);
    assert.equal(w.writes.length, 1);
    assert.equal(w.writes[0].path, '/xrpc/com.atproto.repo.deleteRecord');
    assert.equal(w.writes[0].body.repo, OWNER);
    assert.equal(w.writes[0].body.swapRecord, stray.cid);
    assert.equal(w.records.has(stray.uri), false);
  });
});

test('a guild theory removal in chat without the theory approval asks to sign in again', async () => {
  const w = projectWorld({ textPublishing: true, scope: 'atproto repo:org.itfti.project repo:org.itfti.group repo:org.itfti.supports' });
  const group = w.seed(GROUP, 'self', storedGuild());
  const theory = w.seed(THEORY, '3mwcj3b6uak2a', storedTheory(guildTheory(), '2026-02-01T00:00:00Z', { uri: GUILD_URI, cid: group.cid }));
  await withProjectServer(w, async (base) => {
    const text = payload(await call(base, 'theory_unpublish', { key: '3mwcj3b6uak2a', expectedCid: theory.cid }));
    const refused = await call(base, 'project_confirm', { approvalId: text.approvalId });
    assert.equal(error(refused), 'Your guild needs a new approval. Sign in again, then prepare and review the change.');
    assert.equal(w.writes.length, 0);
  });
});
