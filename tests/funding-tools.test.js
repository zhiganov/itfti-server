import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT } from '../src/rules/projects.js';
import { projectWorld, withProjectServer, call, payload, post, OWNER, OTHER, KEY, DRAFT, uri, publishedProject } from './project-helpers.js';

// Every account, project and funder here is fictional.
const FUNDING = 'org.itfti.funding';
const projectUri = uri(PROJECT, KEY);
const entry = (over = {}) => ({
  funder: { name: 'Riverside Trust', website: 'https://riverside-trust.example' }, outcome: 'awarded',
  programme: 'Open Tools Fund', year: 2025, kind: 'grant', amount: { value: 12000, currency: 'GBP' }, ...over,
});
const fundingWrites = (world) => world.writes.filter(({ body }) => body.collection === FUNDING);
const projectOnly = 'atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange';

test('funding is published, listed, edited and removed with chat approval, each change shown as the page shows it', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'funding_publish', { projectUri, entry: entry() }));
    assert.equal(prepared.publicText.line, 'Riverside Trust · Open Tools Fund · 2025 · grant · £12,000');
    assert.equal(prepared.publicText.attribution, 'Stated by the project.');
    assert.match(prepared.notice, /The funder didn’t confirm it/);
    assert.ok(prepared.approvalId);
    assert.equal(fundingWrites(w).length, 0, 'preparing writes nothing');
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    const [write] = fundingWrites(w);
    assert.equal(write.body.record.project, projectUri);
    assert.equal(write.body.record.createdAt, '2026-12-04T12:00:00Z');

    const listed = payload(await call(base, 'funding_list', { projectUri }));
    assert.equal(listed.funding.length, 1);
    const [{ key, cid }] = listed.funding;
    const edit = payload(await call(base, 'funding_publish', { projectUri, entry: entry({ outcome: 'pending' }), key, expectedCid: cid }));
    assert.deepEqual(edit.diff.map(({ field }) => field), ['outcome']);
    assert.equal(edit.publicText.outcome, 'Waiting for a decision');
    await call(base, 'project_confirm', { approvalId: edit.approvalId });
    assert.equal(fundingWrites(w).at(-1).body.swapRecord, cid);

    const current = payload(await call(base, 'funding_list', {})).funding[0];
    const removal = payload(await call(base, 'funding_unpublish', { key, expectedCid: current.cid }));
    assert.equal(removal.deletions[0].title, 'Riverside Trust');
    await call(base, 'project_confirm', { approvalId: removal.approvalId });
    assert.equal(payload(await call(base, 'funding_list', {})).funding.length, 0);
  });
});

test('without the text grant, funding is approved in the browser on a page that shows the public entry', async () => {
  const w = projectWorld();
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'funding_publish', { projectUri, entry: entry({ evidence: 'https://riverside-trust.example/g' }) }));
    assert.ok(prepared.confirmUrl);
    const id = prepared.pendingId;
    const page = await (await fetch(`${base}/confirm/${id}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(page, /Publish a funding entry/);
    assert.match(page, /This is how it will read on the project page/);
    assert.match(page, /Riverside Trust · Open Tools Fund · 2025 · grant · £12,000/);
    assert.match(page, /The funder didn’t write this/);
    assert.equal(fundingWrites(w).length, 0);
    const response = await post(base, id);
    assert.equal(response.status, 200);
    assert.equal(fundingWrites(w).length, 1);
  });
});

test('an earlier sign-in without funding permission is asked to sign in again, and nothing is written', async () => {
  const w = projectWorld({ scope: projectOnly });
  w.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(w, async (base) => {
    const prepared = payload(await call(base, 'funding_publish', { projectUri, entry: entry() }));
    const page = await fetch(`${base}/confirm/${prepared.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(page.status, 401);
    assert.match(await page.text(), /permission to write project and funding records/);
    assert.equal((await post(base, prepared.pendingId)).status, 401);
    w.state.textPublishing = true;
    const text = payload(await call(base, 'funding_publish', { projectUri, entry: entry() }));
    const refused = await call(base, 'project_confirm', { approvalId: text.approvalId });
    assert.equal(refused.body.result.isError, true);
    assert.match(refused.body.result.content[0].text, /project and funding permissions/);
    assert.match(refused.body.result._meta['mcp/www_authenticate'][0], /^Bearer error="insufficient_scope", scope="atproto [^"]*repo:org\.itfti\.funding[^"]*", resource_metadata="/);
    assert.equal(fundingWrites(w).length, 0);
  });
});

test('unclaimed projects need evidence, and another account\'s or a moved project is refused', async () => {
  const w = projectWorld({ textPublishing: true });
  w.seed(PROJECT, KEY, publishedProject({ unclaimed: true }));
  w.seed(PROJECT, '3mwcj3b6uak2h', publishedProject({ movedTo: projectUri }));
  w.seed(PROJECT, KEY, publishedProject(), OTHER);
  await withProjectServer(w, async (base) => {
    const noEvidence = await call(base, 'funding_publish', { projectUri, entry: entry() });
    assert.match(noEvidence.body.result.content[0].text, /needs an evidence link/);
    const ok = payload(await call(base, 'funding_publish', { projectUri, entry: entry({ evidence: 'https://riverside-trust.example/g' }) }));
    assert.match(ok.publicText.attribution, /says .* received or applied for this funding\. .* hasn’t confirmed it\./);
    for (const target of [uri(PROJECT, KEY, OTHER), uri(PROJECT, '3mwcj3b6uak2h')]) {
      const refused = await call(base, 'funding_publish', { projectUri: target, entry: entry({ evidence: 'https://riverside-trust.example/g' }) });
      assert.equal(refused.body.result.isError, true);
    }
    const extra = await call(base, 'funding_publish', { projectUri, entry: { ...entry({ evidence: 'https://e.example' }), project: projectUri } });
    assert.match(extra.body.result.content[0].text, /"project" is not allowed/);
    assert.equal(fundingWrites(w).length, 0);
  });
});

test('a project draft with funding publishes the project, then each funding entry pointing at it', async () => {
  const w = projectWorld({ textPublishing: true });
  await withProjectServer(w, async (base) => {
    const draft = { format: DRAFT.format, project: DRAFT.project, funding: [entry(), entry({ funder: { name: 'Hillside Fund', website: 'https://hillside.example' }, outcome: 'rejected' })] };
    const prepared = payload(await call(base, 'project_publish', { draft }));
    assert.deepEqual(prepared.funding.map((f) => f.line), ['Riverside Trust · Open Tools Fund · 2025 · grant · £12,000', 'Hillside Fund · Open Tools Fund · 2025 · grant · £12,000']);
    const done = payload(await call(base, 'project_confirm', { approvalId: prepared.approvalId }));
    assert.equal(done.status, 'approved');
    const projectWrite = w.writes.find(({ body }) => body.collection === PROJECT);
    const writes = fundingWrites(w);
    assert.equal(writes.length, 2);
    for (const { body } of writes) assert.equal(body.record.project, uri(PROJECT, projectWrite.body.rkey));
    assert.ok(w.writes.indexOf(projectWrite) < w.writes.indexOf(writes[0]));
  });
});

test('when funding fails after the project, the browser page asks the agent instead of naming tools', async () => {
  const w = projectWorld();
  w.state.beforeWrite = ({ body }) => {
    if (body.collection === FUNDING) throw new Error('fictional outage');
  };
  await withProjectServer(w, async (base) => {
    const draft = { format: DRAFT.format, project: DRAFT.project, funding: [entry()] };
    const prepared = payload(await call(base, 'project_publish', { draft }));
    const response = await post(base, prepared.pendingId);
    assert.equal(response.status, 502);
    const html = await response.text();
    assert.match(html, /The project is saved\. Some funding entries could not be confirmed\. Ask your agent to publish the missing funding\./);
    assert.doesNotMatch(html, /funding_list|funding_publish/);
    assert.match(html, /Fictional Agent has been told\./);
  });
});
