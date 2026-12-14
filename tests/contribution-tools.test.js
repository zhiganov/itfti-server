import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT } from '../src/rules/projects.js';
import { makePart, partPlacement } from '../src/contributions.js';
import { projectWorld, withProjectServer, call, payload, post, cid as cidOf, OWNER, OTHER, KEY, uri, publishedProject } from './project-helpers.js';

// Every account and project here is fictional. OTHER holds the project page;
// OWNER, the signed-in account, describes their part in it.
const CONTRIBUTION = 'org.itfti.contribution';
const projectUri = uri(PROJECT, KEY, OTHER);
const name = publishedProject().name;
const part = (over = {}) => ({ role: 'One editing pass on the meeting guide', kind: 'docs', status: 'done', periodStart: '2025-03', ...over });
const partWrites = (world) => world.writes.filter(({ body }) => body.collection === CONTRIBUTION);
const withoutContribution = 'atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding';
const error = (response) => response.body.result.isError && response.body.result.content[0].text;

test('a part in a project that names you is published, listed, changed and removed with chat approval, shown as confirmed', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject({ contributors: [OWNER] }), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'contribution_publish', { projectUri, part: part() }));
    assert.equal(prepared.project.namesYou, true);
    assert.equal(prepared.publicText.line, 'Confirmed: One editing pass on the meeting guide');
    assert.equal(prepared.publicText.details, 'Docs · Done · From March 2025');
    assert.equal(prepared.notice, `${name} names you, so your part shows as confirmed on your profile and its page.`);
    assert.ok(prepared.approvalId);
    assert.equal(partWrites(w).length, 0, 'preparing writes nothing');
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    assert.match(done.publicUrl, /^https:\/\/app\.itfti\.org\/project\//);
    const [write] = partWrites(w);
    assert.equal(write.body.repo, OWNER);
    assert.deepEqual(write.body.record.project, { name, uri: projectUri });
    assert.equal(write.body.record.periodStart, '2025-03-01T00:00:00.000Z');
    assert.equal(write.body.record.createdAt, '2026-12-04T12:00:00Z');

    const again = await call(base, 'contribution_publish', { projectUri, part: part() });
    assert.match(error(again), /You already published your part in .*contribution_list/);

    const [{ key, cid }] = payload(await call(base, 'contribution_list', { projectUri })).contributions;
    // A change keeps fields the tools don't set.
    const stored = w.records.get(uri(CONTRIBUTION, key));
    stored.value.links = ['https://notes.example/guide'];
    stored.cid = cidOf(stored.value);
    const stale = await call(base, 'contribution_publish', { projectUri, part: part({ status: 'ongoing' }), key, expectedCid: cid });
    assert.match(error(stale), /changed elsewhere/);
    const edit = payload(await call(base, 'contribution_publish', { projectUri, part: part({ status: 'ongoing' }), key, expectedCid: stored.cid }));
    assert.deepEqual(edit.diff.map(({ field }) => field), ['status']);
    await call(base, 'project_confirm', { approvalId: edit.approvalId });
    const changed = partWrites(w).at(-1).body;
    assert.equal(changed.swapRecord, stored.cid);
    assert.deepEqual(changed.record.links, ['https://notes.example/guide']);
    assert.equal(changed.record.createdAt, '2026-12-04T12:00:00Z');

    const current = payload(await call(base, 'contribution_list', {})).contributions[0];
    const removal = payload(await call(base, 'contribution_unpublish', { key, expectedCid: current.cid }));
    assert.equal(removal.deletions[0].title, 'One editing pass on the meeting guide');
    await call(base, 'project_confirm', { approvalId: removal.approvalId });
    assert.equal(payload(await call(base, 'contribution_list', {})).contributions.length, 0);
  });
});

test('without the text grant, a part is approved in the browser on a page with the app’s words', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'contribution_publish', { projectUri, part: part({ summary: 'Tidied the headings and fixed links.' }) }));
    assert.ok(prepared.confirmUrl);
    assert.equal(prepared.project.namesYou, false);
    assert.equal(prepared.publicText.line, 'One editing pass on the meeting guide');
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, new RegExp(`<title>Your part in ${name}</title>`));
    assert.match(page, /This is how it will read/);
    assert.match(page, /doesn’t list you as a contributor, so your part shows under Other contributions on your profile/);
    assert.match(page, /Described by them\./);
    assert.doesNotMatch(page, /Confirmed:/);
    assert.match(page, />Publish your part</);
    assert.match(page, /<p class="undo">Anyone can read this once it’s published\. You can change or remove it later\.<\/p>/);
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /See it on your profile/);
    assert.equal(partWrites(w).length, 1);
  });
});

test('if the page starts naming you after the preview, the part is prepared again so its label stays honest', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'contribution_publish', { projectUri, part: part() }));
    w.seed(PROJECT, KEY, publishedProject({ contributors: [OWNER] }), OTHER);
    const refused = await call(base, 'project_confirm', { approvalId: prepared.approvalId });
    assert.match(error(refused), /changed elsewhere/);
    assert.equal(partWrites(w).length, 0);
  });
});

test('a sign-in without the contribution permission is asked to sign in again, and nothing is written', async () => {
  const w = projectWorld({ scope: withoutContribution });
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'contribution_publish', { projectUri, part: part() }));
    const page = await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(page.status, 401);
    assert.match(await page.text(), /Confirming your part needs a new approval/);
    assert.equal((await post(base, prepared.pendingId)).status, 401);
    w.state.textPublishing = true;
    const text = payload(await call(base, 'contribution_publish', { projectUri, part: part() }));
    const refused = await call(base, 'project_confirm', { approvalId: text.approvalId });
    const message = 'Confirming your part needs a new approval. Sign in again, then prepare and review it.';
    assert.equal(error(refused), message);
    // The scope challenge ChatGPT reads to offer sign-in again (OpenAI Apps SDK), on a tool
    // result so clients that ignore it still show the message.
    assert.equal(refused.status, 200);
    assert.deepEqual(refused.body.result._meta, {
      'mcp/www_authenticate': [
        'Bearer error="insufficient_scope", scope="atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution repo:org.itfti.group repo:org.itfti.supports", ' +
        `resource_metadata="https://mcp.example.test/.well-known/oauth-protected-resource", error_description="${message}"`,
      ],
    });
    assert.equal(partWrites(w).length, 0);
  });
});

test('a moved page, a missing page and bad parts are refused before anything is prepared', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject({ movedTo: uri(PROJECT, '3mwcj3b6uak2h', OTHER) }), OTHER);
  await withProjectServer(w, async (base) => {
    assert.match(error(await call(base, 'contribution_publish', { projectUri, part: part() })), /moved to a new page/);
    assert.match(error(await call(base, 'contribution_publish', { projectUri: uri(PROJECT, '3mwcj3b6uak2j', OTHER), part: part() })), /No published project/);
    assert.match(error(await call(base, 'contribution_publish', { projectUri: 'https://example.test', part: part() })), /at:\/\/ address of a project page/);
  });
  const project = { name: 'Fictional Garden', uri: projectUri };
  assert.throws(() => makePart(part({ role: '  ' }), project), /Say what you did/);
  assert.throws(() => makePart(part({ role: 'x'.repeat(121) }), project), /Keep what you did to 120 characters/);
  assert.throws(() => makePart(part({ summary: 'y'.repeat(501) }), project), /Keep more detail to 500 characters/);
  assert.throws(() => makePart(part({ kind: 'impact' }), project), /kind must be one of/);
  assert.throws(() => makePart(part({ periodEnd: '2024-01' }), project), /Until must be after From/);
  assert.throws(() => makePart({ ...part(), links: [] }, project), /"links" is not allowed/);
  // A value the record already holds can stay, as in the app's form.
  assert.equal(makePart(part({ kind: 'translation' }), project, { ...makePart(part(), project), kind: 'translation' }).kind, 'translation');
});

test('where a part shows matches the app: hidden, moved, confirmed or other', () => {
  const record = { name: 'Fictional Garden', contributors: [OWNER] };
  assert.equal(partPlacement({ did: OTHER, uri: projectUri, record }, OWNER), 'confirmed');
  assert.equal(partPlacement({ did: OWNER, uri: projectUri, record }, OWNER), 'other', 'naming yourself on your own page isn’t confirmation');
  assert.equal(partPlacement({ did: OTHER, uri: projectUri, record: { ...record, contributors: [] } }, OWNER), 'other');
  assert.equal(partPlacement({ did: OTHER, uri: projectUri, record: { ...record, movedTo: projectUri } }, OWNER), 'moved');
});
