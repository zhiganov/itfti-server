import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { did } from './helpers.js';
import { projectWorld, withProjectServer, call, payload, post, OWNER, OTHER, KEY, DRAFT, uri, publishedProject } from './project-helpers.js';

// Handing a page over: OWNER holds the page and OTHER takes it over. Every
// account, project and funder here is fictional.
const FUNDING = 'org.itfti.funding';
const NEW_KEY = '3mwcj3b6uak4a';
const oldUri = uri(PROJECT, KEY);
const newUri = uri(PROJECT, NEW_KEY, OTHER);
const CONTRIBUTOR = did('c');
const theory = (title, over = {}) => ({ ...structuredClone(DRAFT.theoryOfChange), $type: THEORY, title, createdAt: '2026-11-01T00:00:00Z', ...over });
const grant = { $type: FUNDING, project: oldUri, funder: { name: 'Riverside Trust', website: 'https://riverside-trust.example' }, outcome: 'awarded', createdAt: '2026-11-02T00:00:00Z' };
const projectWrites = (w) => w.writes.filter(({ body }) => body.collection === PROJECT);
const cidOf = (w, address) => w.records.get(address).cid;

test('the holder offers a page with chat approval, gets a start link, and can withdraw the offer', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const own = await call(base, 'project_offer', { key: KEY, expectedCid: cidOf(w, oldUri), account: OWNER });
    assert.match(own.body.result.content[0].text, /That’s your own account/);

    const prepared = payload(await call(base, 'project_offer', { key: KEY, expectedCid: cidOf(w, oldUri), account: OTHER }));
    assert.equal(prepared.offeredTo.did, OTHER);
    assert.equal(prepared.startUrl, `https://app.itfti.org/projects/edit/new?from=${encodeURIComponent(oldUri)}`);
    assert.match(prepared.notice, /We don’t notify them/);
    assert.equal(projectWrites(w).length, 0, 'preparing writes nothing');
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    assert.equal(done.startUrl, prepared.startUrl);
    const [write] = projectWrites(w);
    assert.equal(write.body.record.offeredTo, OTHER);
    assert.equal(write.body.record.name, DRAFT.project.name);

    const listed = payload(await call(base, 'project_list', {})).projects[0];
    assert.equal(listed.offeredTo, OTHER);
    const withdraw = payload(await call(base, 'project_offer', { key: KEY, expectedCid: listed.cid, account: null }));
    assert.match(withdraw.notice, /Nothing else changes/);
    await call(base, 'project_confirm', { approvalId: withdraw.approvalId });
    assert.equal(Object.hasOwn(projectWrites(w).at(-1).body.record, 'offeredTo'), false);
  });
});

test('withdrawing after the other account started its page warns first', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  w.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Their page', movedFrom: oldUri }), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_offer', { key: KEY, expectedCid: cidOf(w, oldUri), account: null }));
    assert.deepEqual(prepared.startedPage, { uri: newUri, name: 'Their page' });
    assert.match(prepared.notice, /has already published a page from this one \(Their page\)/);
  });
});

test('the offered account starts its own page from the offer, keeping contributors and readings', async () => {
  const w = projectWorld({ textPublishing: true });
  const reading = { uri: uri(THEORY, '3mwcj3b6uak3z', did('d')), cid: 'bafyreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy' };
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER, contributors: [CONTRIBUTOR], readings: [reading] }));
  await withProjectServer(w, async (base) => {
    const draft = { format: DRAFT.format, project: { ...DRAFT.project, movedFrom: oldUri } };
    const prepared = payload(await call(base, 'project_publish', { draft }, 'other-owner'));
    assert.equal(prepared.startsFrom.uri, oldUri);
    assert.equal(prepared.startsFrom.name, DRAFT.project.name);
    assert.match(prepared.handoverNotice, /its holder marks that page moved/);
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }, 'other-owner'));
    assert.equal(done.status, 'approved');
    const [write] = projectWrites(w);
    assert.equal(write.body.repo, OTHER);
    assert.equal(write.body.record.movedFrom, oldUri);
    assert.deepEqual(write.body.record.contributors, [CONTRIBUTOR]);
    assert.deepEqual(write.body.record.readings, [reading]);
    assert.equal(Object.hasOwn(write.body.record, 'unclaimed'), false);
  });
});

test('a page not offered to the account can’t be started from, and a withdrawn offer stops the publish', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const draft = { format: DRAFT.format, project: { ...DRAFT.project, movedFrom: oldUri } };
    const refused = await call(base, 'project_publish', { draft }, 'other-owner');
    assert.match(refused.body.result.content[0].text, /isn’t offered to your account/);

    w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
    const prepared = payload(await call(base, 'project_publish', { draft }, 'other-owner'));
    w.seed(PROJECT, KEY, publishedProject());
    const stopped = await call(base, 'project_confirm', { approvalId: prepared.approvalId }, 'other-owner');
    assert.match(stopped.body.result.content[0].text, /has withdrawn the offer, or the page has moved. Nothing was published./);
    assert.equal(projectWrites(w).length, 0);

    const unclaimed = { format: DRAFT.format, project: { ...DRAFT.project, movedFrom: oldUri, unclaimed: true } };
    // A page can also move between two accounts that don't run the project.
    w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER, unclaimed: true }));
    const outside = payload(await call(base, 'project_publish', { draft: unclaimed }, 'other-owner'));
    assert.equal(outside.unclaimed, true);
    assert.equal(outside.project.movedFrom, oldUri);
  });
});

test('the holder marks the page moved and removes what is left behind, except a theory kept as a reading', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  const kept = w.seed(THEORY, '3mwcj3b6uak3a', theory('Kept as a reading', { project: { uri: oldUri, cid: cidOf(w, oldUri) } }));
  w.seed(THEORY, '3mwcj3b6uak3b', theory('Left behind', { project: { uri: oldUri, cid: cidOf(w, oldUri) } }));
  w.seed(FUNDING, '3mwcj3b6uak5a', grant);
  w.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Their page', movedFrom: oldUri, readings: [{ uri: kept.uri, cid: kept.cid }] }), OTHER);
  await withProjectServer(w, async (base) => {
    const wrong = await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: uri(PROJECT, NEW_KEY, did('e')) });
    assert.match(wrong.body.result.content[0].text, /must be in the account this page is offered to/);

    const prepared = payload(await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: newUri, removeLeftBehind: true }));
    assert.match(prepared.notice, /^You can’t undo this\./);
    assert.deepEqual(prepared.removes.map(({ title }) => title), ['Left behind', 'Riverside Trust']);
    assert.equal(prepared.newPage.uri, newUri);
    // A move can't be undone, so even a chat-publishing connection gets a browser link.
    assert.equal(prepared.approvalId, undefined);
    assert.match(prepared.confirmUrl, /\/confirm\//);
    assert.equal(w.writes.length, 0);
    assert.equal((await post(base, prepared.pendingId)).status, 200);
    const done = payload(await call(base, 'project_publish_wait', { pendingId: prepared.pendingId }));
    assert.equal(done.status, 'approved');
    // The new owner's handle was read for the preview, so the link uses it (itfti-website#163).
    assert.equal(done.publicUrl, `https://app.itfti.org/project/maple-desk.example.test/${NEW_KEY}`);
    const moved = w.records.get(oldUri).value;
    assert.equal(moved.movedTo, newUri);
    assert.equal(Object.hasOwn(moved, 'offeredTo'), false);
    assert.ok(w.records.has(kept.uri), 'a theory the new page keeps as a reading stays');
    assert.equal(w.records.has(uri(THEORY, '3mwcj3b6uak3b')), false);
    assert.equal(w.records.has(uri(FUNDING, '3mwcj3b6uak5a')), false);
  });
});

test('a page that doesn’t start from this one can’t be the move target, and an unoffered page can’t move', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject());
  w.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Unrelated' }), OTHER);
  await withProjectServer(w, async (base) => {
    const unoffered = await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: newUri });
    assert.match(unoffered.body.result.content[0].text, /Offer this page first with project_offer/);
    w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
    const unrelated = await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: newUri });
    assert.match(unrelated.body.result.content[0].text, /doesn’t start from this one/);
  });
});

test('without the text grant, the move is approved in the browser on a page that says it can’t be undone', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  w.seed(FUNDING, '3mwcj3b6uak5a', grant);
  w.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Their page', movedFrom: oldUri }), OTHER);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: newUri, removeLeftBehind: true }));
    assert.ok(prepared.confirmUrl);
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /Mark your project page moved/);
    assert.match(page, /You can’t undo this\./);
    assert.match(page, /Also removed from your account/);
    assert.match(page, /Funding: Riverside Trust/);
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 200);
    assert.equal(w.records.get(oldUri).value.movedTo, newUri);
    assert.equal(w.records.has(uri(FUNDING, '3mwcj3b6uak5a')), false);
  });
});

test('the offer confirmation page shows the start link to send', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_offer', { key: KEY, expectedCid: cidOf(w, oldUri), account: OTHER }));
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /Offer your project page to another account/);
    assert.match(page, /We don’t notify them/);
    assert.ok(page.includes(encodeURIComponent(oldUri)));
    const done = await (await post(base, prepared.pendingId)).text();
    assert.match(done, /Send them this link to start their page/);
    assert.equal(w.records.get(oldUri).value.offeredTo, OTHER);
  });
});

test('the browser page for a page started from an offer says where it starts', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  await withProjectServer(w, async (base) => {
    const draft = { format: DRAFT.format, project: { ...DRAFT.project, movedFrom: oldUri }, theoryOfChange: DRAFT.theoryOfChange };
    const prepared = payload(await call(base, 'project_publish', { draft }, 'other-owner'));
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OTHER } })).text();
    assert.match(page, new RegExp(`This page starts from <strong>${DRAFT.project.name}</strong> by Fictional Neighbours Network`));
    assert.match(page, /After you publish, they mark that page moved/);
  });
});

test('a move that leaves records behind asks the agent to remove them, not to run tools', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  w.seed(FUNDING, '3mwcj3b6uak5a', grant);
  w.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Their page', movedFrom: oldUri }), OTHER);
  w.state.beforeWrite = ({ path, body }) => {
    if (path.endsWith('deleteRecord') && body.collection === FUNDING) throw new Error('fictional outage');
  };
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_move', { key: KEY, expectedCid: cidOf(w, oldUri), newProjectUri: newUri, removeLeftBehind: true }));
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 502);
    const html = await response.text();
    assert.match(html, /The page moved\. 1 of the records left behind could not be removed\. Ask your agent to remove them\./);
    assert.doesNotMatch(html, /theory_unpublish|funding_unpublish/);
  });
});

test('the offer page says the offer can be withdrawn and shows the link plainly; the result offers to copy it; the move page adds no undo line', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_offer', { key: KEY, expectedCid: cidOf(w, oldUri), account: OTHER }));
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /<p class="undo">You can withdraw the offer until the page moves\.<\/p>/);
    // Before approval the offer doesn't exist yet, so there's nothing to copy.
    assert.doesNotMatch(page, /Copy link/);
    const done = await (await post(base, prepared.pendingId)).text();
    assert.match(done, /data-copy="start-link" hidden>Copy link<\/button>/);
    assert.match(done, /has been told\. You can close this tab and go back to the chat\./);
  });
  const moving = projectWorld();
  moving.seed(PROJECT, KEY, publishedProject({ offeredTo: OTHER }));
  moving.seed(PROJECT, NEW_KEY, publishedProject({ name: 'Their page', movedFrom: oldUri }), OTHER);
  await withProjectServer(moving, async (base) => {
    const prepared = payload(await call(base, 'project_move', { key: KEY, expectedCid: cidOf(moving, oldUri), newProjectUri: newUri }));
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /You can’t undo this\./);
    assert.doesNotMatch(page, /class="undo"/);
  });
});
