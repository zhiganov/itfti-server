import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT } from '../src/rules/projects.js';
import { guildRecord } from '../src/guilds.js';
import { projectWorld, withProjectServer, call, payload, post, cid as cidOf, OWNER, OTHER, KEY, uri, publishedProject } from './project-helpers.js';

// Every account, guild and project here is fictional. OWNER, the signed-in
// account, holds the guild; OTHER holds the project page it supports.
const GROUP = 'org.itfti.group';
const SUPPORTS = 'org.itfti.supports';
const projectUri = uri(PROJECT, KEY, OTHER);
const name = publishedProject().name;
const SUPPORT_KEY = '3mwcj3b6uak2h';
const guild = (over = {}) => ({
  name: 'Fictional Facilitators Guild', summary: 'Keeps a fictional practice library going.', areas: ['facilitation'],
  links: [{ label: 'Fictional site', url: 'https://guild.example.test' }], ...over,
});
const storedGuild = (over = {}) => ({ $type: GROUP, kind: 'guild', ...guild(), createdAt: '2026-01-01T00:00:00.000Z', ...over });
const storedSupport = (over = {}) => ({
  $type: SUPPORTS, project: { name, did: OTHER, uri: projectUri }, covers: 'Peer review', periodStart: '2026-03-01T00:00:00.000Z',
  status: 'ongoing', createdAt: '2026-03-02T00:00:00.000Z', ...over,
});
const guildWrites = (world) => world.writes.filter(({ body }) => body.collection === GROUP || body.collection === SUPPORTS);
const withoutGuild = 'atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution';
const error = (response) => response.body.result.isError && response.body.result.content[0].text;
const page = async (base, id) => (await fetch(`${base}/confirm/${id}`, { headers: { 'x-browser-did': OWNER } })).text();
const oneSided = (text) => {
  assert.doesNotMatch(text, /part of/i);
  assert.doesNotMatch(text, /approved by/i);
};

test('a guild is published, read back, edited and removed with chat approval', async () => {
  const w = projectWorld({ textPublishing: true });
  await withProjectServer(w, async (base) => {
    const empty = payload(await call(base, 'guild_get'));
    assert.equal(empty.guild, null);
    assert.deepEqual(empty.supports, []);

    const prepared = payload(await call(base, 'guild_publish', { guild: guild() }));
    assert.equal(prepared.account.did, OWNER);
    assert.equal(prepared.guild.kind, 'guild');
    assert.equal(prepared.before, null);
    assert.ok(prepared.approvalId);
    assert.equal(guildWrites(w).length, 0, 'preparing writes nothing');
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    assert.deepEqual(done.uris, [`at://${OWNER}/${GROUP}/self`]);
    assert.match(done.publicUrl, /^https:\/\/app\.itfti\.org\/guild\//);
    const [write] = guildWrites(w);
    assert.equal(write.path, '/xrpc/com.atproto.repo.putRecord');
    assert.equal(write.body.rkey, 'self');
    assert.equal(write.body.swapRecord, null);
    assert.equal(write.body.record.createdAt, '2026-12-04T12:00:00.000Z');

    const read = payload(await call(base, 'guild_get'));
    assert.equal(read.guild.record.name, 'Fictional Facilitators Guild');
    const { cid } = read.guild;

    // An edit keeps the fields left out, and "" or [] clears one.
    const edit = payload(await call(base, 'guild_publish', { guild: { summary: 'A new fictional summary.', links: [] } }));
    assert.deepEqual(edit.diff.map(({ field }) => field), ['links', 'summary']);
    assert.equal(edit.guild.name, 'Fictional Facilitators Guild');
    assert.deepEqual(edit.guild.areas, ['facilitation']);
    assert.equal('links' in edit.guild, false);
    await call(base, 'project_confirm', { approvalId: edit.approvalId });
    const edited = guildWrites(w).at(-1).body;
    assert.equal(edited.swapRecord, cid);
    assert.equal(edited.record.createdAt, '2026-12-04T12:00:00.000Z');
    assert.equal(edited.record.updatedAt, '2026-12-04T12:00:00.000Z');

    const cleared = payload(await call(base, 'guild_publish', { guild: { summary: '' } }));
    assert.equal('summary' in cleared.guild, false);
    const unchanged = payload(await call(base, 'guild_publish', { guild: { name: 'Fictional Facilitators Guild' } }));
    assert.equal(unchanged.unchanged, true);
    assert.equal(unchanged.approvalId, undefined);

    const current = payload(await call(base, 'guild_get')).guild;
    const removal = payload(await call(base, 'guild_unpublish', { expectedCid: current.cid }));
    assert.deepEqual(removal.deletions, [{ uri: `at://${OWNER}/${GROUP}/self`, cid: current.cid, title: 'Fictional Facilitators Guild' }]);
    assert.equal(removal.notice, 'Its supports stay until you remove them.');
    assert.ok(removal.approvalId, 'a removal can be approved in chat, as project removals can');
    const removed = payload(await call(base, 'project_confirm', { approvalId: removal.approvalId }));
    assert.equal(removed.status, 'approved');
    assert.equal(guildWrites(w).at(-1).path, '/xrpc/com.atproto.repo.deleteRecord');
    assert.equal(payload(await call(base, 'guild_get')).guild, null);
  });
});

test('guild fields are checked with the app\'s rules, and a stale guild is never overwritten', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(GROUP, 'self', storedGuild());
  await withProjectServer(w, async (base) => {
    assert.match(error(await call(base, 'guild_publish', { guild: { kind: 'club' } })), /guild: field "kind" is not allowed/);
    assert.match(error(await call(base, 'guild_publish', { guild: { areas: 'facilitation' } })), /Areas of impact must be an array of strings/);
    assert.match(error(await call(base, 'guild_publish', { guild: { links: [{ label: 'x', url: 'http://plain.example' }] } })), /Guild link/);
    assert.match(error(await call(base, 'guild_publish', { guild: { name: 'x'.repeat(121) } })), /name/);
    assert.match(error(await call(base, 'guild_unpublish', { expectedCid: 'bafyold' })), /changed elsewhere/);

    const edit = payload(await call(base, 'guild_publish', { guild: { summary: 'Changed.' } }));
    // Someone changes the guild in the app before approval.
    w.seed(GROUP, 'self', storedGuild({ summary: 'Changed in the app.' }));
    const stale = await call(base, 'project_confirm', { approvalId: edit.approvalId });
    assert.match(error(stale), /changed elsewhere/);
    assert.equal(guildWrites(w).length, 0);
  });
});

test('guildRecord keeps fields it is not given, as the app\'s editor does', () => {
  const previous = storedGuild({ reports: [{ id: 'r1', title: 'Fictional review', url: 'https://guild.example.test/r', revision: '1', provenance: 'self-report', state: 'current' }] });
  const record = guildRecord({ name: '  Renamed  ' }, previous, '2026-12-04T12:00:00.000Z');
  assert.equal(record.name, 'Renamed');
  assert.deepEqual(record.reports, previous.reports);
  assert.equal(record.createdAt, previous.createdAt);
  assert.equal(record.updatedAt, '2026-12-04T12:00:00.000Z');
});

test('guild_get reads another account\'s guild by handle or DID, with its supports validated and sorted', async () => {
  const w = projectWorld();
  w.seed(GROUP, 'self', storedGuild({ name: 'River Guild' }), OTHER);
  w.seed(SUPPORTS, '3mwcj3b6uak2h', storedSupport({ status: 'ended', periodEnd: '2026-06-30T23:59:59.999Z' }), OTHER);
  w.seed(SUPPORTS, '3mwcj3b6uak2i', storedSupport({ covers: 'Maintenance help' }), OTHER);
  w.seed(SUPPORTS, '3mwcj3b6uak2j', { $type: SUPPORTS, project: { name: '' }, createdAt: 'not a date' }, OTHER);
  await withProjectServer(w, async (base) => {
    for (const actor of ['@river-guild.example.test', OTHER]) {
      const found = payload(await call(base, 'guild_get', { actor }));
      assert.equal(found.account.did, OTHER);
      assert.equal(found.guild.record.name, 'River Guild');
      assert.equal(found.guild.uri, `at://${OTHER}/${GROUP}/self`);
      assert.deepEqual(found.supports.map(({ key }) => key), ['3mwcj3b6uak2i', '3mwcj3b6uak2h'], 'ongoing first; an invalid record is left out');
      assert.deepEqual(found.supports[0].shown, { project: name, covers: 'Covers: Maintenance help', period: 'Since March 2026', ended: false });
      assert.deepEqual(found.supports[1].shown, { project: name, covers: 'Covers: Peer review', period: 'March 2026 to June 2026', ended: true });
    }
    assert.match(error(await call(base, 'guild_get', { actor: 'nobody.example.test' })), /No account has that handle/);
  });
});

test('a support for a pasted handle link is stored by DID with the page\'s name, then edited, ended and removed in chat', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'support_publish', {
      support: { project: `https://app.itfti.org/project/river-guild.example.test/${KEY}`, covers: 'Peer review', since: '2026-03' },
    }));
    assert.deepEqual(prepared.project, { uri: projectUri, name });
    assert.deepEqual(prepared.publicText, { project: name, covers: 'Covers: Peer review', period: 'Since March 2026', ended: false });
    assert.equal(prepared.notice, 'The guild says it supports these. The projects haven’t confirmed it.');
    oneSided(JSON.stringify(prepared));
    assert.equal(guildWrites(w).length, 0);
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    const [write] = guildWrites(w);
    assert.equal(write.path, '/xrpc/com.atproto.repo.createRecord');
    assert.deepEqual(write.body.record.project, { name, did: OTHER, uri: projectUri });
    assert.equal(write.body.record.periodStart, '2026-03-01T00:00:00.000Z');
    assert.equal(write.body.record.status, 'ongoing');
    const key = write.body.rkey;

    // The at:// form, by handle, names the same page.
    const byUri = payload(await call(base, 'support_publish', { support: { project: `at://river-guild.example.test/${PROJECT}/${KEY}` } }));
    assert.equal(byUri.support.project.uri, projectUri);

    const [entry] = payload(await call(base, 'guild_get')).supports;
    assert.match(error(await call(base, 'support_publish', { support: { covers: 'x' }, key, expectedCid: 'bafyold' })), /changed elsewhere/);
    const edit = payload(await call(base, 'support_publish', { support: { covers: 'Peer review and hosting', until: '2027-06' }, key, expectedCid: entry.cid }));
    assert.deepEqual(edit.diff.map(({ field }) => field), ['covers', 'periodEnd']);
    assert.equal(edit.support.periodStart, '2026-03-01T00:00:00.000Z', 'an edit keeps the month it was given');
    assert.equal(edit.support.periodEnd, '2027-06-30T23:59:59.999Z');
    assert.equal(edit.support.status, 'ongoing');
    await call(base, 'project_confirm', { approvalId: edit.approvalId });
    assert.equal(guildWrites(w).at(-1).body.swapRecord, entry.cid);

    const current = payload(await call(base, 'guild_get')).supports[0];
    const end = payload(await call(base, 'support_end', { key, expectedCid: current.cid }));
    assert.equal(end.support.status, 'ended');
    assert.equal(end.support.periodEnd, '2026-12-01T00:00:00.000Z', 'until the first day of this month');
    assert.equal(end.publicText.ended, true);
    assert.equal(end.notice, 'The guild page will show it as ended. The guild says it supports these. The projects haven’t confirmed it.');
    await call(base, 'project_confirm', { approvalId: end.approvalId });

    const ended = payload(await call(base, 'guild_get')).supports[0];
    const removal = payload(await call(base, 'support_unpublish', { key, expectedCid: ended.cid }));
    assert.deepEqual(removal.deletions, [{ uri: `at://${OWNER}/${SUPPORTS}/${key}`, cid: ended.cid, title: name }]);
    await call(base, 'project_confirm', { approvalId: removal.approvalId });
    assert.deepEqual(payload(await call(base, 'guild_get')).supports, []);
  });
});

test('ending a support keeps an earlier end, and support input is checked', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  const old = w.seed(SUPPORTS, SUPPORT_KEY, storedSupport({ periodEnd: '2026-06-30T23:59:59.999Z' }));
  await withProjectServer(w, async (base) => {
    const end = payload(await call(base, 'support_end', { key: SUPPORT_KEY, expectedCid: old.cid }));
    assert.equal(end.support.periodEnd, '2026-06-30T23:59:59.999Z');
    assert.equal(end.support.status, 'ended');
    assert.deepEqual(end.diff.map(({ field }) => field), ['status']);

    assert.match(error(await call(base, 'support_publish', { support: { covers: 'x' } })), /This project address is incomplete/);
    assert.match(error(await call(base, 'support_publish', { support: { project: 'https://elsewhere.example/project/x/y' } })), /This project address is incomplete/);
    assert.match(error(await call(base, 'support_publish', { support: { project: projectUri.replace(KEY, '3mwcj3b6uak2z') } })), /No published project at this address/);
    assert.match(error(await call(base, 'support_publish', { support: { project: projectUri, since: '2026-06', until: '2026-03' } })), /Until must be after Since/);
    assert.match(error(await call(base, 'support_publish', { support: { project: projectUri, since: 202603 } })), /since must be a month/);
    assert.match(error(await call(base, 'support_publish', { support: { project: projectUri, status: 'ended' } })), /support: field "status" is not allowed/);
    assert.match(error(await call(base, 'support_end', { key: 'self', expectedCid: old.cid })), /record key is invalid/);
    // A support until a month already over is ended, as in the app.
    const past = payload(await call(base, 'support_publish', { support: { project: projectUri, since: '2025-01', until: '2025-06' } }));
    assert.equal(past.support.status, 'ended');
    assert.equal(guildWrites(w).length, 0);
  });
});

test('without the text grant, guild changes are approved in the browser, on pages drawn like the guild page', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const newGuild = payload(await call(base, 'guild_publish', { guild: guild({ supportProfile: 'https://guild.example.test/itf-manifest.json' }) }));
    assert.ok(newGuild.confirmUrl);
    assert.equal(newGuild.approvalId, undefined);
    let html = await page(base, newGuild.pendingId);
    assert.match(html, /<title>Publish your guild<\/title>/);
    assert.match(html, /<h2>This is how it will read on the guild page<\/h2>/);
    assert.match(html, /<section class="preview" aria-labelledby="guild-name">/);
    assert.match(html, /Fictional Facilitators Guild/);
    assert.match(html, /<h3>Guild links<\/h3>/);
    assert.match(html, /Support this guild/);
    assert.match(html, />Publish guild<\/button>/);
    assert.match(html, /Anyone can read this once it’s published\. You can change or remove it later\./);
    oneSided(html);
    assert.equal(guildWrites(w).length, 0);
    let response = await post(base, newGuild.pendingId);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /Fictional Agent has been told\./);
    assert.equal(guildWrites(w).length, 1);
    const waited = payload(await call(base, 'project_publish_wait', { pendingId: newGuild.pendingId }));
    assert.equal(waited.status, 'approved');

    const edit = payload(await call(base, 'guild_publish', { guild: { name: 'Renamed Guild' } }));
    html = await page(base, edit.pendingId);
    assert.match(html, /<title>Publish changes to your guild<\/title>/);
    assert.match(html, /<h2>What changes<\/h2>/);
    assert.match(html, /<h3>Name<\/h3>[\s\S]*<h4>Before<\/h4><p class="multiline">Fictional Facilitators Guild<\/p>[\s\S]*<h4>After<\/h4><p class="multiline">Renamed Guild<\/p>/);
    assert.match(html, />Publish changes<\/button>/);

    const support = payload(await call(base, 'support_publish', { support: { project: projectUri, covers: 'Peer review', since: '2026-03' } }));
    html = await page(base, support.pendingId);
    assert.match(html, /<title>Publish a support<\/title>/);
    assert.match(html, /<p>For the project <strong>Maple Desk<\/strong>\.<\/p>/);
    assert.match(html, /<a href="https:\/\/app\.itfti\.org\/project\/[^"]+"[^>]*>Maple Desk<\/a><span class="hint"> · active<\/span>/);
    assert.match(html, /<p class="hint">Covers: Peer review<\/p>/);
    assert.match(html, /<p class="hint support-period">Since March 2026<\/p>/);
    assert.match(html, /The guild says it supports these\. The projects haven’t confirmed it\./);
    assert.match(html, />Publish support<\/button>/);
    oneSided(html);
    response = await post(base, support.pendingId);
    assert.equal(response.status, 200);

    const [entry] = payload(await call(base, 'guild_get')).supports;
    const changeSupport = payload(await call(base, 'support_publish', { support: { covers: 'Hosting' }, key: entry.key, expectedCid: entry.cid }));
    html = await page(base, changeSupport.pendingId);
    assert.match(html, /<title>Publish changes to a support<\/title>/);
    assert.match(html, /<h3>What the support covers<\/h3>/);

    const end = payload(await call(base, 'support_end', { key: entry.key, expectedCid: entry.cid }));
    html = await page(base, end.pendingId);
    assert.match(html, /<title>End a support<\/title>/);
    assert.match(html, /The guild page will show it as ended\./);
    assert.match(html, /<p class="hint support-period">March 2026 to December 2026 <span class="badge">Ended<\/span><\/p>/);
    assert.match(html, /<h3>Until<\/h3>[\s\S]*<h4>After<\/h4><p class="multiline">December 2026<\/p>/);
    assert.match(html, />End support<\/button>/);
    oneSided(html);

    const removal = payload(await call(base, 'support_unpublish', { key: entry.key, expectedCid: entry.cid }));
    html = await page(base, removal.pendingId);
    assert.match(html, /<title>Remove a support<\/title>/);
    assert.match(html, /<h2>Support to remove<\/h2>\n<section class="preview removal"/);
    assert.match(html, /This deletes the record from your account, and links to it stop working\./);
    assert.match(html, />Remove support<\/button>/);

    const group = payload(await call(base, 'guild_get')).guild;
    const removeGuild = payload(await call(base, 'guild_unpublish', { expectedCid: group.cid }));
    html = await page(base, removeGuild.pendingId);
    assert.match(html, /<title>Remove your guild<\/title>/);
    assert.match(html, /<h2>Guild to remove<\/h2>\n<section class="preview removal"/);
    assert.match(html, /Its supports stay until you remove them\./);
    assert.match(html, /This deletes the record from your account, and links to it stop working\./);
    assert.match(html, />Remove guild<\/button>/);
    response = await post(base, removeGuild.pendingId);
    assert.equal(response.status, 200);
    assert.equal(payload(await call(base, 'guild_get')).guild, null);
    assert.equal(payload(await call(base, 'guild_get')).supports.length, 1, 'its supports stay');
  });
});

test('a sign-in from before the guild tools is asked to sign in again, and nothing is written', async () => {
  const w = projectWorld({ scope: withoutGuild });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'guild_publish', { guild: guild() }));
    const response = await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(response.status, 401);
    const html = await response.text();
    assert.match(html, /<title>Sign in again<\/title>/);
    assert.match(html, /Your guild needs a new approval\. Sign in again, then review it\./);
    assert.match(html, /href="\/auth\/login\?return=\/confirm\//);
    assert.equal((await post(base, prepared.pendingId)).status, 401);

    w.state.textPublishing = true;
    for (const [name, args] of [['guild_publish', { guild: guild() }], ['support_publish', { support: { project: projectUri } }]]) {
      const text = payload(await call(base, name, args));
      const refused = await call(base, 'project_confirm', { approvalId: text.approvalId });
      assert.equal(refused.body.result.isError, true);
      assert.equal(refused.body.result.content[0].text, 'Your guild needs a new approval. Sign in again, then prepare and review the change.');
      assert.match(refused.body.result._meta['mcp/www_authenticate'][0],
        /^Bearer error="insufficient_scope", scope="atproto [^"]*repo:org\.itfti\.group repo:org\.itfti\.supports", resource_metadata="/);
    }
    assert.equal(guildWrites(w).length, 0);
  });
});

test('a chat approval is bound to its account, connection and grant', async () => {
  const w = projectWorld({ textPublishing: true });
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'guild_publish', { guild: guild() }));
    for (const token of ['other-client', 'other-owner']) {
      const refused = await call(base, 'project_confirm', { approvalId: prepared.approvalId }, token);
      assert.match(error(refused), /reviewed change is unavailable for this connection/);
    }
    assert.equal(guildWrites(w).length, 0);
    assert.equal(payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId })).status, 'approved');
    assert.match(error(await call(base, 'project_confirm', { approvalId: prepared.approvalId })), /unavailable/);
  });
});

test('a guild write the account server does not confirm says so on the page: Check your guild', async () => {
  const w = projectWorld();
  w.state.beforeWrite = ({ body }) => {
    if (body.collection === GROUP) throw new Error('fictional outage');
  };
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'guild_publish', { guild: guild() }));
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 502);
    const html = await response.text();
    assert.match(html, /<title>Check your guild/);
    assert.match(html, /Check your guild<\/h1>[\s\S]*The change could not be confirmed\. Check your guild before preparing another change\./);
    assert.match(html, /Fictional Agent has been told\./);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: prepared.pendingId })).status, 'cancelled');
  });
});

test('a support preview uses the stored name when the page can no longer be read', async () => {
  const w = projectWorld({ textPublishing: true });
  const stored = w.seed(SUPPORTS, SUPPORT_KEY, storedSupport({ project: { name: 'Gone Project', did: OTHER, uri: projectUri } }));
  await withProjectServer(w, async (base) => {
    const removal = payload(await call(base, 'support_unpublish', { key: SUPPORT_KEY, expectedCid: stored.cid }));
    assert.equal(removal.deletions[0].title, 'Gone Project');
    assert.equal(removal.project.name, 'Gone Project');
    assert.equal(cidOf(stored.value), stored.cid);
  });
});

test('after a rename, guild_get and support previews show the page\'s live name, not the copy saved in the support (itfti-website#162)', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  const stored = w.seed(SUPPORTS, SUPPORT_KEY, storedSupport({ project: { name: 'Old Name', did: OTHER, uri: projectUri } }));
  await withProjectServer(w, async (base) => {
    const [entry] = payload(await call(base, 'guild_get')).supports;
    assert.equal(entry.shown.project, name);
    assert.equal(entry.record.project.name, 'Old Name', 'the record itself is returned as stored');
    const removal = payload(await call(base, 'support_unpublish', { key: SUPPORT_KEY, expectedCid: stored.cid }));
    assert.equal(removal.project.name, name);
    assert.equal(removal.deletions[0].title, name);
    assert.doesNotMatch(JSON.stringify(removal.publicText ?? {}), /Old Name/);
  });
});

test('a browser-approved support page names the project by its live name (itfti-website#162)', async () => {
  const w = projectWorld({ scope: undefined });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  const stored = w.seed(SUPPORTS, SUPPORT_KEY, storedSupport({ project: { name: 'Old Name', did: OTHER, uri: projectUri } }));
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'support_end', { key: SUPPORT_KEY, expectedCid: stored.cid }));
    assert.ok(prepared.confirmUrl, 'without the text grant it is approved in the browser');
    const html = await page(base, new URL(prepared.confirmUrl).pathname.split('/').pop());
    assert.match(html, new RegExp(`For the project <strong>${name}</strong>`));
    // The exact record still shows its saved copy; only the prose uses the live name.
    assert.doesNotMatch(html, /<strong>Old Name<\/strong>|aria-label="Old Name"/);
  });
});
