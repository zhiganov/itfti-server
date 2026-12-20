import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { did } from './helpers.js';
import { projectWorld, withProjectServer, call, payload, post, OWNER, OTHER, KEY, DRAFT, uri, publishedProject } from './project-helpers.js';

// The people a page names and the reconstructions it shows (#88, slice 2).
// OWNER holds the page. Every account and project here is fictional.
const pageUri = uri(PROJECT, KEY);
const OAK = did('c');
const ELM = did('d');
const OAK_HANDLE = 'oak-hall.example.test';
const profiles = {
  [OWNER]: { handle: 'maple-desk.example.test', displayName: 'Fictional Neighbours Network' },
  [OTHER]: { handle: 'river-guild.example.test', displayName: 'River Guild' },
  [OAK]: { handle: OAK_HANDLE, displayName: 'Oak Hall' },
  [ELM]: { handle: 'elm-lab.example.test' },
};
const error = (response) => response.body.result.isError && response.body.result.content[0].text;
const projectWrites = (w) => w.writes.filter(({ body }) => body.collection === PROJECT);
const cidOf = (w, address) => w.records.get(address).cid;
const theory = (title, over = {}) => ({ ...structuredClone(DRAFT.theoryOfChange), $type: THEORY, title, createdAt: '2026-11-01T00:00:00Z', ...over });

function world(options = {}, extra = {}) {
  const w = projectWorld(options);
  w.state.profiles = { ...profiles };
  w.handles.set(OAK_HANDLE, OAK);
  w.handles.set('elm-lab.example.test', ELM);
  w.seed(PROJECT, KEY, publishedProject(extra));
  return w;
}

// A reconstruction of this page by another account, as the app shows one.
function reading(w, key, title, { actor = OTHER, view = 'inferred', project = pageUri } = {}) {
  return w.seed(THEORY, key, theory(title, { view, project: { uri: project, cid: 'bafkreifoetmfh2grx6ewkt4yojsikrgywjy3ruhph3hxf5w3bozatxwg3q' } }), actor);
}

test('contributors: chat approval names people by handle, writes only contributors and swaps on the CID', async () => {
  const w = world({ textPublishing: true }, { contributors: [ELM] });
  const before = w.records.get(pageUri);
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_contributors', { key: KEY, expectedCid: before.cid, add: [`@${OAK_HANDLE}`], remove: ['elm-lab.example.test'] }));
    assert.equal(prepared.account.did, OWNER);
    assert.deepEqual(prepared.project, { uri: pageUri, name: DRAFT.project.name });
    assert.deepEqual(prepared.added, [{ did: OAK, handle: OAK_HANDLE, displayName: 'Oak Hall' }]);
    assert.deepEqual(prepared.removed, [{ did: ELM, handle: 'elm-lab.example.test' }]);
    assert.deepEqual(prepared.after.map(({ handle }) => handle), [OAK_HANDLE]);
    assert.equal(prepared.notice, 'Anyone can see who a page names. We don’t notify them. Each person can confirm their part from their own account.');
    assert.ok(prepared.approvalId);
    assert.equal(prepared.confirmUrl, undefined);
    assert.equal(w.writes.length, 0, 'preparing writes nothing');

    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    assert.equal(done.message, 'Contributors saved. We don’t notify them.');
    const [write] = projectWrites(w);
    assert.equal(write.body.swapRecord, before.cid);
    assert.deepEqual(write.body.record, { ...before.value, contributors: [OAK], updatedAt: '2026-12-04T12:00:00Z' });
  });
});

test('contributors: removing everyone deletes the field, and a no-op change is unchanged', async () => {
  const w = world({ textPublishing: true }, { contributors: [OAK] });
  await withProjectServer(w, async (base) => {
    const same = payload(await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(w, pageUri), add: [OAK, OAK_HANDLE] }));
    assert.equal(same.unchanged, true);
    assert.equal(same.approvalId, undefined);
    const prepared = payload(await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(w, pageUri), remove: [OAK] }));
    assert.deepEqual(prepared.after, []);
    await call(base, 'project_confirm', { approvalId: prepared.approvalId });
    assert.equal(Object.hasOwn(projectWrites(w)[0].body.record, 'contributors'), false);
  });
});

test('contributors: the browser page shows the approved title, lists and button', async () => {
  const w = world({}, { contributors: [ELM] });
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(w, pageUri), add: [OAK], remove: [ELM] }));
    assert.equal(prepared.approvalId, undefined);
    assert.match(prepared.confirmUrl, /\/confirm\//);
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /<title>[^<]*Change your project’s contributors/);
    assert.match(page, />Save contributors</);
    assert.match(page, /<h2>Added<\/h2><ul><li>Oak Hall \(@oak-hall\.example\.test\)<\/li>/);
    assert.match(page, /<h2>Removed<\/h2><ul><li>@elm-lab\.example\.test<\/li>/);
    assert.match(page, /<h2>Contributors after this change<\/h2>/);
    assert.match(page, /We don’t notify them\./);
    assert.equal((await post(base, prepared.pendingId)).status, 200);
    const done = payload(await call(base, 'project_publish_wait', { pendingId: prepared.pendingId }));
    assert.equal(done.status, 'approved');
    assert.deepEqual(projectWrites(w)[0].body.record.contributors, [OAK]);
  });
});

test('contributors: refusals use the approved words and write nothing', async () => {
  const w = world({ textPublishing: true }, { contributors: [ELM] });
  const expectedCid = cidOf(w, pageUri);
  await withProjectServer(w, async (base) => {
    const refuse = async (args, token) => error(await call(base, 'project_contributors', { key: KEY, expectedCid, ...args }, token));
    assert.equal(await refuse({}), 'Add or remove at least one contributor.');
    assert.equal(await refuse({ add: [], remove: [] }), 'Add or remove at least one contributor.');
    assert.equal(await refuse({ add: ['nobody.example.test'] }), 'No account found for nobody.example.test.');
    w.state.profiles[did('e')] = null;
    assert.equal(await refuse({ add: [did('e')] }), `No account found for ${did('e')}.`);
    assert.equal(await refuse({ remove: [OAK_HANDLE] }), 'Oak Hall isn’t named on this page.');
    assert.equal(await refuse({ add: Array.from({ length: 51 }, (_, i) => `person-${i}.example.test`) }), 'Name up to 50 contributors.');
    assert.equal(await refuse({ expectedCid: 'bafy-stale', add: [OAK] }), 'This record changed elsewhere. Ask your agent to prepare it again.');
    // The key names a page in the signed-in account: another account has none there.
    assert.equal(await refuse({ add: [OAK] }, 'other-owner'), 'This record changed elsewhere. Ask your agent to prepare it again.');
    assert.equal(await refuse({ key: '3mwcj3b6uak9z', add: [OAK] }), 'This record changed elsewhere. Ask your agent to prepare it again.');
    assert.equal(w.writes.length, 0);
  });
});

test('contributors: a list that would pass 50 people is refused', async () => {
  const many = Array.from({ length: 50 }, (_, i) => `did:plc:${String(i).padStart(24, 'x')}`);
  const w = world({ textPublishing: true }, { contributors: many });
  await withProjectServer(w, async (base) => {
    const refused = await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(w, pageUri), add: [OAK] });
    assert.equal(error(refused), 'Name up to 50 contributors.');
  });
});

test('contributors: a moved page and a page changed before approval are refused', async () => {
  const w = world({ textPublishing: true }, { movedTo: uri(PROJECT, '3mwcj3b6uak4a', OTHER) });
  await withProjectServer(w, async (base) => {
    assert.equal(error(await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(w, pageUri), add: [OAK] })), 'This page has already moved.');
  });
  const v = world({ textPublishing: true });
  await withProjectServer(v, async (base) => {
    const prepared = payload(await call(base, 'project_contributors', { key: KEY, expectedCid: cidOf(v, pageUri), add: [OAK] }));
    v.seed(PROJECT, KEY, publishedProject({ name: 'Changed elsewhere' }));
    const stale = await call(base, 'project_confirm', { approvalId: prepared.approvalId });
    assert.match(error(stale), /changed elsewhere/);
    assert.equal(projectWrites(v).length, 0);
  });
});

test('readings: chat approval pins the current version and writes only readings', async () => {
  const w = world({ textPublishing: true });
  const theirs = reading(w, '3mwcj3b6uak3a', 'How Maple Desk may help, as read by River Guild');
  const before = w.records.get(pageUri);
  await withProjectServer(w, async (base) => {
    const byHandle = theirs.uri.replace(OTHER, 'river-guild.example.test');
    const prepared = payload(await call(base, 'project_readings', { key: KEY, expectedCid: before.cid, show: [byHandle] }));
    assert.deepEqual(prepared.shown, [{ uri: theirs.uri, title: 'How Maple Desk may help, as read by River Guild', author: { did: OTHER, handle: 'river-guild.example.test', displayName: 'River Guild' } }]);
    assert.deepEqual(prepared.noLongerShown, []);
    assert.deepEqual(prepared.after.map(({ uri: address }) => address), [theirs.uri]);
    assert.equal(prepared.notice, `These show on your page under “Reconstructed by others”, marked “Not confirmed by ${DRAFT.project.name}”. We don’t notify their authors.`);
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.message, 'Saved. The page shows the reconstructions you chose.');
    const [write] = projectWrites(w);
    assert.equal(write.body.swapRecord, before.cid);
    assert.deepEqual(write.body.record, { ...before.value, readings: [{ uri: theirs.uri, cid: theirs.cid }], updatedAt: '2026-12-04T12:00:00Z' });

    // Showing it again changes nothing; stopping deletes the field.
    const again = payload(await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), show: [theirs.uri] }));
    assert.equal(again.unchanged, true);
    const hide = payload(await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), hide: [byHandle] }));
    assert.deepEqual(hide.noLongerShown.map(({ title }) => title), ['How Maple Desk may help, as read by River Guild']);
    await call(base, 'project_confirm', { approvalId: hide.approvalId });
    assert.equal(Object.hasOwn(projectWrites(w).at(-1).body.record, 'readings'), false);
  });
});

test('readings: a reconstruction of the page this one started from can be shown', async () => {
  const origin = uri(PROJECT, '3mwcj3b6uak4a', OTHER);
  const w = world({ textPublishing: true }, { movedFrom: origin });
  const theirs = reading(w, '3mwcj3b6uak3a', 'Read from the earlier page', { actor: ELM, project: origin });
  await withProjectServer(w, async (base) => {
    // Only once the earlier page agrees it moved here, as the app checks before showing them (#103).
    const refused = await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), show: [theirs.uri] });
    assert.match(refused.body.result.content[0].text, /isn’t a reconstruction of this page/);
    w.seed(PROJECT, '3mwcj3b6uak4a', publishedProject({ name: 'Earlier page', movedTo: pageUri }), OTHER);
    const prepared = payload(await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), show: [theirs.uri] }));
    assert.equal(prepared.shown[0].title, 'Read from the earlier page');
  });
});

test('readings: hide takes a bounded list (#103)', async () => {
  const w = world({ textPublishing: true });
  await withProjectServer(w, async (base) => {
    const many = Array.from({ length: 21 }, (_, i) => `at://${ELM}/org.itfti.theoryOfChange/3mwcj3b6uak${String(i).padStart(2, '2')}`);
    const refused = await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), hide: many });
    assert.match(refused.body.result.content[0].text, /hide takes up to 20 addresses/);
  });
});

test('readings: the browser page shows the approved title, lists and button, and a changed reconstruction stops the write', async () => {
  const w = world();
  const theirs = reading(w, '3mwcj3b6uak3a', 'River Guild reading');
  const old = reading(w, '3mwcj3b6uak3b', 'Older reading', { actor: ELM });
  w.seed(PROJECT, KEY, publishedProject({ readings: [{ uri: old.uri, cid: old.cid }] }));
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), show: [theirs.uri], hide: [old.uri] }));
    assert.equal(prepared.approvalId, undefined);
    const page = await (await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /<title>[^<]*Choose reconstructions on your project page/);
    assert.match(page, />Save</);
    assert.match(page, /<h2>Shown<\/h2><ul><li>River Guild reading, by River Guild<\/li>/);
    assert.match(page, /<h2>No longer shown<\/h2><ul><li>Older reading, by @elm-lab\.example\.test<\/li>/);
    // Its author changes it after the preview: nothing is written.
    reading(w, '3mwcj3b6uak3a', 'River Guild reading, revised');
    assert.equal((await post(base, prepared.pendingId)).status, 409);
    assert.equal(projectWrites(w).length, 0);
  });
});

test('readings: refusals use the approved words and write nothing', async () => {
  const w = world({ textPublishing: true });
  const own = reading(w, '3mwcj3b6uak3a', 'My own version', { actor: OWNER });
  const elsewhere = reading(w, '3mwcj3b6uak3b', 'Another page', { project: uri(PROJECT, '3mwcj3b6uak4b', OTHER) });
  const stated = reading(w, '3mwcj3b6uak3c', 'Stated by them', { view: 'stated' });
  const expectedCid = cidOf(w, pageUri);
  await withProjectServer(w, async (base) => {
    const refuse = async (args, token) => error(await call(base, 'project_readings', { key: KEY, expectedCid, ...args }, token));
    assert.equal(await refuse({}), 'Show or stop showing at least one reconstruction.');
    assert.equal(await refuse({ show: [own.uri] }), 'That’s your own version. Your own versions already belong to the page.');
    assert.equal(await refuse({ show: [elsewhere.uri] }), 'That isn’t a reconstruction of this page.');
    assert.equal(await refuse({ show: [stated.uri] }), 'That isn’t a reconstruction of this page.');
    assert.equal(await refuse({ show: [pageUri] }), 'That isn’t a reconstruction of this page.');
    assert.equal(await refuse({ show: [uri(THEORY, '3mwcj3b6uak3z', OTHER)] }), 'That reconstruction can’t be read. Its author may have removed it.');
    assert.equal(await refuse({ show: Array.from({ length: 11 }, (_, i) => uri(THEORY, `3mwcj3b6uak${'abcdefghijk'[i]}a`, OTHER)) }), 'Show up to 10 reconstructions.');
    assert.equal(await refuse({ show: [elsewhere.uri], expectedCid: 'bafy-stale' }), 'This record changed elsewhere. Ask your agent to prepare it again.');
    assert.equal(await refuse({ show: [elsewhere.uri] }, 'other-owner'), 'This record changed elsewhere. Ask your agent to prepare it again.');
    assert.equal(w.writes.length, 0);
  });
});

test('readings: a page already listing 10 can’t show an 11th', async () => {
  const w = world({ textPublishing: true });
  const listed = Array.from({ length: 10 }, (_, i) => reading(w, `3mwcj3b6uak${'abcdefghij'[i]}b`, `Reading ${i + 1}`));
  w.seed(PROJECT, KEY, publishedProject({ readings: listed.map(({ uri: address, cid }) => ({ uri: address, cid })) }));
  const next = reading(w, '3mwcj3b6uakzz', 'One more');
  await withProjectServer(w, async (base) => {
    assert.equal(error(await call(base, 'project_readings', { key: KEY, expectedCid: cidOf(w, pageUri), show: [next.uri] })), 'Show up to 10 reconstructions.');
  });
});

test('project_publish drafts still can’t carry contributors or readings', async () => {
  const w = world({ textPublishing: true }, { contributors: [OAK] });
  await withProjectServer(w, async (base) => {
    const contributors = await call(base, 'project_publish', { draft: { format: DRAFT.format, projectUri: pageUri, project: { name: 'Maple Desk', contributors: [ELM] } } });
    assert.match(error(contributors), /field "contributors" is not allowed in a draft/);
    const readings = await call(base, 'project_publish', { draft: { format: DRAFT.format, projectUri: pageUri, project: { name: 'Maple Desk', readings: [] } } });
    assert.match(error(readings), /field "readings" is not allowed in a draft\. Use project_readings\./);
    assert.equal(w.writes.length, 0);
  });
});
