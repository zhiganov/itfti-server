import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { SCOPE } from '../src/rules/config.js';
import { projectWorld, withProjectServer, call, payload, post, OWNER, OTHER, KEY, THEORY_KEY, DRAFT, uri, publishedProject } from './project-helpers.js';

const inferred = { ...DRAFT.theoryOfChange, view: 'inferred' };

test('project tools require sign-in and keep browser approval without a text grant', async () => {
  await withProjectServer(projectWorld(), async (base) => {
    for (const name of ['project_list', 'project_publish', 'project_unpublish', 'theory_unpublish', 'project_publish_wait', 'project_confirm']) {
      assert.equal((await call(base, name, {}, null)).status, 401, name);
    }
    const response = await call(base, 'project_publish', { draft: DRAFT });
    assert.equal(response.status, 200);
    assert.ok(payload(response).pendingId);
  });
});

test('text-only project creation, edit and removal use one exact chat approval', async () => {
  const w = projectWorld({ textPublishing: true });
  const draft = { format: DRAFT.format, project: DRAFT.project };
  await withProjectServer(w, async (base) => {
    const first = payload(await call(base, 'project_publish', { draft }));
    assert.equal(first.account.handle, 'maple-desk.example.test');
    assert.ok(first.approvalId);
    assert.equal(first.confirmUrl, undefined);
    for (const token of ['other-client', 'other-owner']) {
      assert.equal((await call(base, 'project_confirm', { approvalId: first.approvalId }, token)).body.result.isError, true);
    }
    assert.equal(w.writes.length, 0);
    const saved = payload(await call(base, 'project_confirm', { approvalId: first.approvalId, project: { name: 'Unreviewed' } }));
    assert.equal(saved.status, 'approved');
    assert.deepEqual(w.writes[0].body.record, first.project);
    assert.equal((await call(base, 'project_confirm', { approvalId: first.approvalId })).body.result.isError, true);

    const projectUri = saved.uris[0];
    const same = payload(await call(base, 'project_publish', { draft: { ...draft, projectUri } }));
    assert.equal(same.unchanged, true);
    assert.equal(same.approvalId, undefined);
    const edit = payload(await call(base, 'project_publish', { draft: { ...draft, projectUri, project: { ...draft.project, name: 'Reviewed name' } } }));
    assert.deepEqual(edit.diff, [{ field: 'name', before: draft.project.name, after: 'Reviewed name' }]);
    const beforeCid = w.records.get(projectUri).cid;
    assert.equal(payload(await call(base, 'project_confirm', { approvalId: edit.approvalId })).status, 'approved');
    assert.equal(w.writes[1].body.swapRecord, beforeCid);

    const updatedCid = w.records.get(projectUri).cid;
    const removal = payload(await call(base, 'project_unpublish', {
      key: projectUri.split('/').at(-1), expectedCid: updatedCid, includeTheories: false,
    }));
    assert.deepEqual(removal.deletions, [{ uri: projectUri, cid: updatedCid, title: 'Reviewed name' }]);
    assert.equal(removal.confirmUrl, undefined);
    assert.equal(payload(await call(base, 'project_confirm', { approvalId: removal.approvalId })).status, 'approved');
    assert.equal(w.records.has(projectUri), false);
    assert.equal(w.writes.length, 3);
  });
});

test('a theory diagram still needs a browser and revocation stops a text approval', async () => {
  const w = projectWorld({ textPublishing: true });
  await withProjectServer(w, async (base) => {
    const diagram = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.ok(diagram.confirmUrl);
    assert.equal(diagram.approvalId, undefined);
    assert.equal((await call(base, 'project_confirm', { approvalId: diagram.pendingId })).body.result.isError, true);

    const draft = { format: DRAFT.format, project: DRAFT.project };
    const text = payload(await call(base, 'project_publish', { draft }));
    let scopeChecks = 0;
    w.state.beforeScope = () => {
      if (++scopeChecks === 2) w.state.textPublishing = false;
    };
    assert.equal((await call(base, 'project_confirm', { approvalId: text.approvalId })).body.result.isError, true);
    assert.equal(scopeChecks, 2);
    assert.equal(w.writes.length, 0);
  });
});

test('draft rules refuse wrong format, missing graph nodes and another repo', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const badGraph = structuredClone(DRAFT);
    badGraph.theoryOfChange.links[0].to = 'missing';
    for (const draft of [{ ...DRAFT, format: 'wrong' }, badGraph, { ...DRAFT, projectUri: uri(PROJECT, KEY, OTHER) }]) {
      const response = await call(base, 'project_publish', { draft });
      assert.equal(response.body.result.isError, true);
    }
    assert.equal(world.writes.length, 0);
  });
});

test('new project preview writes nothing; browser approval writes project then new stated theory', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.equal(preview.account.handle, 'maple-desk.example.test');
    assert.match(preview.theoryText, /Weekly form workshops/);
    assert.equal(world.writes.length, 0);
    const page = await fetch(`${base}/confirm/${preview.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(page.status, 200);
    const csp = page.headers.get('content-security-policy');
    assert.match(csp, /style-src 'self' 'unsafe-inline'/);
    assert.match(csp, /script-src 'self';/);
    assert.ok(!csp.includes("script-src 'unsafe-inline'"));
    assert.match(await page.text(), /Maple Desk/);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.deepEqual(world.writes.map((w) => w.body.collection), [PROJECT, THEORY]);
    assert.ok(world.writes.every((w) => w.path.endsWith('createRecord')));
    const [project, theory] = world.writes;
    const saved = world.records.get(uri(PROJECT, project.body.rkey));
    assert.deepEqual(theory.body.record.project, { uri: saved.uri, cid: saved.cid });
    const outcome = payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId }));
    assert.equal(outcome.status, 'approved');
    assert.equal(outcome.uris.length, 2);
    assert.match(outcome.publicUrl, /app\.itfti\.org\/project\//);
    assert.equal((await post(base, preview.pendingId)).status, 404);
    assert.equal(world.writes.length, 2);
    assert.deepEqual(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })), outcome);
  });
});

test('an unclaimed project and inferred theory publish only after the browser shows the reconstruction notice', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: {
      ...DRAFT, project: { ...DRAFT.project, unclaimed: true }, theoryOfChange: inferred,
    } }));
    assert.equal(preview.unclaimed, true);
    assert.equal(preview.theory.view, 'inferred');
    assert.equal(world.writes.length, 0);
    const page = await fetch(`${base}/confirm/${preview.pendingId}`, { headers: { 'x-browser-did': OWNER } });
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /<strong>Fictional Neighbours Network<\/strong> made this page\. Maple Desk hasn&#39;t claimed it and didn&#39;t write the theory of change below\./);
    assert.match(html, /If you run Maple Desk and want this page claimed, changed or removed, email <a href="mailto:hello@citizeninfra\.org">hello@citizeninfra\.org<\/a>\./);
    assert.doesNotMatch(html, /Contact the page holder/);
    assert.match(html, /<h2>Theory of change, reconstructed by Fictional Neighbours Network<\/h2>/);
    assert.equal(world.writes.length, 0);

    assert.equal((await post(base, preview.pendingId)).status, 200);
    const [project, theory] = world.writes;
    assert.deepEqual(world.writes.map(({ body }) => body.collection), [PROJECT, THEORY]);
    assert.equal(project.body.record.unclaimed, true);
    assert.equal(theory.body.record.view, 'inferred');
    const saved = world.records.get(uri(PROJECT, project.body.rkey));
    assert.deepEqual(theory.body.record.project, { uri: saved.uri, cid: saved.cid });
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'approved');
  });
});

test('ordinary projects, including an explicitly cleared unclaimed flag, cannot publish inferred theories', async () => {
  const world = projectWorld();
  const ordinary = world.seed(PROJECT, KEY, publishedProject());
  const unclaimed = world.seed(PROJECT, THEORY_KEY, publishedProject({ unclaimed: true }));
  await withProjectServer(world, async (base) => {
    for (const draft of [
      { ...DRAFT, theoryOfChange: inferred },
      { format: DRAFT.format, projectUri: ordinary.uri, theoryOfChange: inferred },
      { ...DRAFT, projectUri: unclaimed.uri, project: { ...DRAFT.project, unclaimed: false }, theoryOfChange: inferred },
    ]) {
      const response = await call(base, 'project_publish', { draft });
      assert.equal(response.body.result.isError, true);
      assert.match(response.body.result.content[0].text, /Use a stated theory of change/);
    }
    // And the project's own theory can't go on a page for a project the account doesn't run.
    const stated = await call(base, 'project_publish', { draft: { format: DRAFT.format, projectUri: unclaimed.uri, theoryOfChange: { ...inferred, view: 'stated' } } });
    assert.match(stated.body.result.content[0].text, /must be your reconstruction/);
    assert.equal(world.writes.length, 0);
  });
});

test('an edit keeps the existing unclaimed flag when the draft omits it', async () => {
  const world = projectWorld();
  const current = world.seed(PROJECT, KEY, publishedProject({ unclaimed: true }));
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: {
      ...DRAFT, projectUri: current.uri, project: { ...DRAFT.project, name: 'Revised Maple Desk' }, theoryOfChange: inferred,
    } }));
    assert.equal(preview.project.unclaimed, true);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes[0].body.swapRecord, current.cid);
    const saved = world.records.get(current.uri);
    assert.equal(saved.value.unclaimed, true);
    assert.deepEqual(world.writes[1].body.record.project, { uri: saved.uri, cid: saved.cid });
  });
});

test('an edit changes only the fields the draft names; an empty value clears one', async () => {
  const world = projectWorld({ textPublishing: true });
  const current = world.seed(PROJECT, KEY, publishedProject({ supportProfile: 'https://maple-desk.example/support', contributors: [OTHER] }));
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: {
      format: DRAFT.format, projectUri: current.uri, project: { name: 'Revised Maple Desk' },
    } }));
    // Only the name changes in the diff; nothing else is removed.
    assert.deepEqual(preview.diff.map(({ field }) => field), ['name']);
    await call(base, 'project_confirm', { approvalId: preview.approvalId });
    const saved = world.records.get(current.uri).value;
    assert.equal(saved.name, 'Revised Maple Desk');
    for (const field of ['summary', 'areas', 'links', 'reports', 'status', 'supportProfile', 'contributors', 'createdAt']) {
      assert.deepEqual(saved[field], current.value[field], field);
    }

    // "" and [] clear optional fields. A draft always names the project and
    // never sets contributors, which stay as the record has them.
    const latest = world.records.get(current.uri);
    const cleared = payload(await call(base, 'project_publish', { draft: {
      format: DRAFT.format, projectUri: current.uri, project: { name: 'Revised Maple Desk', supportProfile: '', links: [] },
    } }));
    assert.deepEqual(cleared.diff.map(({ field }) => field).sort(), ['links', 'supportProfile']);
    await call(base, 'project_confirm', { approvalId: cleared.approvalId });
    const after = world.records.get(current.uri).value;
    assert.equal(after.supportProfile, undefined);
    assert.equal(after.links, undefined);
    assert.deepEqual(after.contributors, [OTHER]);
    assert.equal(after.summary, latest.value.summary);
  });
});

test('API routes never receive the confirmation inline-style policy', async () => {
  await withProjectServer(projectWorld(), async (base) => {
    for (const path of ['/health', '/api/profiles', '/api/areas']) {
      const response = await fetch(`${base}${path}`);
      assert.equal(response.status, 200);
      assert.ok(!(response.headers.get('content-security-policy') ?? '').includes('unsafe-inline'));
      await response.text();
    }
    const response = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    assert.ok(!(response.headers.get('content-security-policy') ?? '').includes('unsafe-inline'));
    await response.text();
  });
});

test('a held MCP wait completes when the browser decides, without a second request', async () => {
  const world = projectWorld({ waitTimeoutMs: 50000 });
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    const waiting = call(base, 'project_publish_wait', { pendingId: preview.pendingId });
    const response = await post(base, preview.pendingId, 'changes_requested', 'Please clarify the uncertainty.');
    assert.equal(response.status, 200);
    assert.deepEqual(payload(await waiting), { status: 'changes_requested', note: 'Please clarify the uncertainty.' });
    assert.equal(world.writes.length, 0);
  });
});

test('revision notes accept 1,000 characters and refuse oversized or empty notes before claiming', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.equal((await post(base, preview.pendingId, 'changes_requested', 'x'.repeat(1001))).status, 400);
    assert.equal((await post(base, preview.pendingId, 'changes_requested', '  ')).status, 400);
    const note = '字'.repeat(1000);
    assert.equal((await post(base, preview.pendingId, 'changes_requested', note)).status, 200);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).note, note);
    assert.equal(world.writes.length, 0);
  });
});

test('edit keeps managed fields, returns field diff and uses the old CID as swapRecord', async () => {
  const world = projectWorld();
  const original = publishedProject({
    contributors: [OTHER], movedTo: uri(PROJECT, THEORY_KEY),
    readings: [{ uri: uri(THEORY, THEORY_KEY, OTHER), cid: 'bafkreifoetmfh2grx6ewkt4yojsikrgywjy3ruhph3hxf5w3bozatxwg3q' }],
  });
  const old = world.seed(PROJECT, KEY, original);
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: { format: DRAFT.format, projectUri: old.uri, project: { name: 'Maple Desk revised' } } }));
    assert.deepEqual(preview.project.contributors, original.contributors);
    assert.deepEqual(preview.project.readings, original.readings);
    assert.equal(preview.project.movedTo, original.movedTo);
    assert.equal(preview.project.createdAt, original.createdAt);
    assert.ok(preview.diff.some((d) => d.field === 'name' && d.after === 'Maple Desk revised'));
    assert.ok(!preview.diff.some((d) => ['contributors', 'readings', 'movedTo', 'createdAt'].includes(d.field)));
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes[0].body.swapRecord, old.cid);
    assert.ok(world.writes[0].path.endsWith('putRecord'));
    assert.equal(world.writes[0].body.record.updatedAt, '2026-12-04T12:00:00Z');
  });
});

for (const draft of [DRAFT, { ...DRAFT, project: { ...DRAFT.project, unclaimed: true }, theoryOfChange: inferred }]) {
  test(`a failed ${draft.theoryOfChange.view} theory offers a fresh approval that retries only that theory`, async () => {
    const world = projectWorld();
    world.state.failTheory = true;
    await withProjectServer(world, async (base) => {
      const preview = payload(await call(base, 'project_publish', { draft }));
      assert.equal((await post(base, preview.pendingId)).status, 502);
      const partial = payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId }));
      assert.equal(partial.status, 'partial');
      assert.ok(partial.retryConfirmUrl);
      world.state.failTheory = false;
      assert.equal((await post(base, partial.retryPendingId)).status, 200);
      assert.deepEqual(world.writes.map(({ body }) => body.collection), [PROJECT, THEORY, THEORY]);
      assert.equal(world.writes[1].body.rkey, world.writes[2].body.rkey);
      assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: partial.retryPendingId })).status, 'approved');
    });
  });
}

test('InvalidSwap and changed-before-approval never overwrite', async () => {
  for (const before of [false, true]) {
    const world = projectWorld();
    const old = world.seed(PROJECT, KEY, publishedProject());
    await withProjectServer(world, async (base) => {
      const preview = payload(await call(base, 'project_publish', { draft: { format: DRAFT.format, projectUri: old.uri, project: { name: 'Edited' } } }));
      if (before) world.seed(PROJECT, KEY, publishedProject({ name: 'Changed elsewhere' }));
      else world.state.invalidSwap = true;
      const response = await post(base, preview.pendingId);
      assert.equal(response.status, 409);
      assert.match(await response.text(), /changed elsewhere/i);
      assert.equal(world.records.get(old.uri).value.name, before ? 'Changed elsewhere' : 'Maple Desk');
      assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'cancelled');
    });
  }
});

test('a theory-only publication references the unchanged current project and writes only a theory', async () => {
  const world = projectWorld();
  const project = world.seed(PROJECT, KEY, publishedProject());
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: {
      format: DRAFT.format, projectUri: project.uri, theoryOfChange: DRAFT.theoryOfChange,
    } }));
    assert.equal(preview.project, null);
    assert.deepEqual(preview.diff, []);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes.length, 1);
    assert.equal(world.writes[0].body.collection, THEORY);
    assert.deepEqual(world.writes[0].body.record.project, { uri: project.uri, cid: project.cid });
    const outcome = payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId }));
    assert.equal(outcome.uris.length, 1);
    assert.ok(outcome.uris[0].includes(THEORY));
    assert.deepEqual(world.records.get(project.uri), project);
  });
});

test('a theory-only inferred draft leaves the unclaimed project intact and refuses a stale approval', async () => {
  const world = projectWorld();
  const project = world.seed(PROJECT, KEY, publishedProject({ unclaimed: true }));
  const draft = { format: DRAFT.format, projectUri: project.uri, theoryOfChange: inferred };
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft }));
    assert.equal(preview.project, null);
    assert.equal(preview.unclaimed, true);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.deepEqual(world.records.get(project.uri), project);
    assert.deepEqual(world.writes.map(({ body }) => body.collection), [THEORY]);
    assert.deepEqual(world.writes[0].body.record.project, { uri: project.uri, cid: project.cid });

    const stale = payload(await call(base, 'project_publish', { draft }));
    world.seed(PROJECT, KEY, { ...project.value, unclaimed: false });
    assert.equal((await post(base, stale.pendingId)).status, 409);
    assert.equal(world.writes.length, 1);
  });
});

test('revocation during an in-flight failed theory cannot create another approval link', async () => {
  const world = projectWorld();
  let entered, release;
  const started = new Promise((resolve) => { entered = resolve; });
  const resume = new Promise((resolve) => { release = resolve; });
  world.state.failTheory = true;
  world.state.beforeWrite = async ({ body }) => {
    if (body.collection === THEORY) { entered(); await resume; }
  };
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    const approving = post(base, preview.pendingId);
    await started;
    world.pending.removeAll(OWNER);
    release();
    const response = await approving;
    assert.equal(response.status, 502);
    assert.ok(!(await response.text()).includes('Review and retry'));
    assert.equal(world.store.maps.get('pending-writes').size, 0);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'expired');
  });
});

test('revocation during the final read prevents the first account write', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    world.state.beforeRead = (url) => {
      if (url.pathname.endsWith('getRecord')) world.pending.removeAll(OWNER);
    };
    assert.equal((await post(base, preview.pendingId)).status, 502);
    assert.equal(world.writes.length, 0);
  });
});

test('expiry during the API scope check cannot dispatch an account write', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    let checks = 0;
    world.state.beforeScope = () => {
      if (++checks === 2) world.state.now += 600001;
    };
    assert.equal((await post(base, preview.pendingId)).status, 502);
    assert.equal(checks, 2);
    assert.equal(world.writes.length, 0);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'expired');
  });
});

test('old scopes and wrong restored accounts write nothing and retain the preview for sign-in', async () => {
  for (const wrongSub of [false, true]) {
    const world = projectWorld({ scope: wrongSub ? SCOPE : 'atproto repo:org.itfti.profile' });
    world.state.wrongSub = wrongSub;
    await withProjectServer(world, async (base) => {
      if (!wrongSub) {
        const profile = await call(base, 'profile_prepare_update', { changes: { summary: 'A fictional profile edit with the old scope.' } });
        assert.equal(profile.body.result.isError, undefined);
      }
      const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
      const page = await fetch(`${base}/confirm/${preview.pendingId}`, { headers: { 'x-browser-did': OWNER } });
      assert.equal(page.status, 401);
      assert.match(await page.text(), /Sign in again/);
      assert.equal((await post(base, preview.pendingId)).status, 401);
      assert.equal(world.writes.length, 0);
      assert.ok(world.pending.peek(preview.pendingId));
      world.state.scope = SCOPE; world.state.wrongSub = false;
      assert.equal((await post(base, preview.pendingId)).status, 200);
    });
  }
});

test('wait reports still_waiting, cancellation, changes, expiry and refuses another DID or client', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'still_waiting');
    for (const token of ['other-owner', 'other-client']) {
      assert.equal((await call(base, 'project_publish_wait', { pendingId: preview.pendingId }, token)).body.result.isError, true);
    }
    assert.equal((await post(base, preview.pendingId, 'confirm', '', OTHER)).status, 403);
    assert.equal((await post(base, preview.pendingId, 'confirm', '', OWNER, 'https://other.example.test')).status, 403);
    const note = '<img src=x onerror=alert(1)> Please revise the assumptions.';
    const requested = await post(base, preview.pendingId, 'changes_requested', note);
    const html = await requested.text();
    assert.equal(requested.status, 200);
    assert.match(html, /&lt;img/);
    assert.ok(!html.includes('<img src=x'));
    assert.deepEqual(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })), { status: 'changes_requested', note });
    const cancelled = payload(await call(base, 'project_publish', { draft: DRAFT }));
    await post(base, cancelled.pendingId, 'cancel');
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: cancelled.pendingId })).status, 'cancelled');
    const expired = payload(await call(base, 'project_publish', { draft: DRAFT }));
    world.state.now += 600001;
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: expired.pendingId })).status, 'expired');
    assert.equal((await post(base, expired.pendingId)).status, 404);
    assert.equal(world.writes.length, 0);
  });
});

test('project_list groups paginated theories by project, and marks versions a page does not show', async () => {
  const world = projectWorld();
  const ordinary = world.seed(PROJECT, KEY, publishedProject());
  const unclaimed = world.seed(PROJECT, THEORY_KEY, publishedProject({ unclaimed: true }));
  const theory = (project, view) => ({
    ...DRAFT.theoryOfChange, $type: THEORY, view, project: { uri: project.uri, cid: project.cid },
    createdAt: '2026-01-01T00:00:00Z',
  });
  world.seed(THEORY, 'ordinary-stated', theory(ordinary, 'stated'));
  world.seed(THEORY, 'ordinary-inferred', theory(ordinary, 'inferred'));
  const outside = world.seed(THEORY, 'unclaimed-inferred', theory(unclaimed, 'inferred'));
  world.seed(THEORY, 'other-reading', theory(unclaimed, 'inferred'), OTHER);
  await withProjectServer(world, async (base) => {
    const { projects } = payload(await call(base, 'project_list'));
    const ownPage = projects.find(({ key }) => key === KEY);
    assert.equal(ownPage.unclaimed, false);
    // A reconstruction on a page the account runs is listed, so it can be removed, but not shown.
    assert.deepEqual(ownPage.theories.map(({ key, view, shown }) => [key, view, shown]).sort(),
      [['ordinary-inferred', 'inferred', false], ['ordinary-stated', 'stated', true]]);
    const unclaimedPage = projects.find(({ key }) => key === THEORY_KEY);
    assert.equal(unclaimedPage.unclaimed, true);
    assert.deepEqual(unclaimedPage.theories.map(({ key, cid, view }) => [key, cid, view]),
      [['unclaimed-inferred', outside.cid, 'inferred']]);
    assert.ok(world.reads.some((u) => u.includes('cursor=2')));
    assert.equal(world.writes.length, 0);
  });
});

test('removal previews exact versions, hidden ones included, and leaves other accounts\' readings alone', async () => {
  for (const includeTheories of [false, true]) {
    const world = projectWorld();
    const project = world.seed(PROJECT, KEY, publishedProject());
    const theory = { ...DRAFT.theoryOfChange, $type: THEORY, project: { uri: project.uri, cid: project.cid }, createdAt: '2026-01-01T00:00:00Z' };
    world.seed(THEORY, THEORY_KEY, theory);
    const reading = world.seed(THEORY, 'reading', { ...theory, view: 'inferred' });
    const foreign = world.seed(THEORY, 'foreign', { ...theory, view: 'inferred' }, OTHER);
    await withProjectServer(world, async (base) => {
      const preview = payload(await call(base, 'project_unpublish', { key: KEY, expectedCid: project.cid, includeTheories }));
      assert.equal(preview.deletions.length, includeTheories ? 3 : 1);
      assert.equal(world.writes.length, 0);
      assert.equal((await post(base, preview.pendingId)).status, 200);
      assert.equal(world.records.has(project.uri), false);
      assert.equal(world.records.has(uri(THEORY, THEORY_KEY)), !includeTheories);
      assert.equal(world.records.has(reading.uri), !includeTheories);
      assert.equal(world.records.has(foreign.uri), true);
      assert.ok(world.writes.every((w) => w.body.swapRecord && w.body.repo === OWNER));
    });
  }
});

test('theory_unpublish uses its expected CID and wait returns approved', async () => {
  const world = projectWorld();
  const project = world.seed(PROJECT, KEY, publishedProject());
  const theory = world.seed(THEORY, THEORY_KEY, { ...DRAFT.theoryOfChange, $type: THEORY, project: { uri: project.uri, cid: project.cid }, createdAt: '2026-01-01T00:00:00Z' });
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'theory_unpublish', { key: THEORY_KEY, expectedCid: theory.cid }));
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.records.has(project.uri), true);
    assert.equal(world.records.has(theory.uri), false);
    assert.equal(world.writes[0].body.swapRecord, theory.cid);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId })).status, 'approved');
  });
});

test('theory_unpublish removes only its selected inferred version, even after the page is claimed', async () => {
  const world = projectWorld();
  const project = world.seed(PROJECT, KEY, publishedProject({ unclaimed: true }));
  const record = { ...inferred, $type: THEORY, project: { uri: project.uri, cid: project.cid }, createdAt: '2026-01-01T00:00:00Z' };
  const theory = world.seed(THEORY, THEORY_KEY, record);
  const foreign = world.seed(THEORY, 'foreign-reading', record, OTHER);
  await withProjectServer(world, async (base) => {
    const args = { key: THEORY_KEY, expectedCid: theory.cid };
    const preview = payload(await call(base, 'theory_unpublish', args));
    assert.equal(preview.unclaimed, true);
    assert.deepEqual(preview.deletions, [{ uri: theory.uri, cid: theory.cid }]);
    // The page says the account runs it now, so the version no longer shows: it can still go.
    const claimed = world.seed(PROJECT, KEY, { ...project.value, unclaimed: false });
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.records.has(theory.uri), false);
    assert.deepEqual(world.records.get(project.uri), claimed);
    assert.deepEqual(world.records.get(foreign.uri), foreign);
    assert.deepEqual(world.writes[0].body, { repo: OWNER, collection: THEORY, rkey: THEORY_KEY, swapRecord: theory.cid });
  });
});

test('removing an unclaimed project can also remove its listed inferred versions', async () => {
  const world = projectWorld();
  const project = world.seed(PROJECT, KEY, publishedProject({ unclaimed: true }));
  const record = { ...inferred, $type: THEORY, project: { uri: project.uri, cid: project.cid }, createdAt: '2026-01-01T00:00:00Z' };
  const theory = world.seed(THEORY, THEORY_KEY, record);
  const foreign = world.seed(THEORY, 'foreign-reading', record, OTHER);
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_unpublish', { key: KEY, expectedCid: project.cid, includeTheories: true }));
    assert.deepEqual(preview.deletions, [{ uri: project.uri, cid: project.cid }, { uri: theory.uri, cid: theory.cid }]);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.records.has(project.uri), false);
    assert.equal(world.records.has(theory.uri), false);
    assert.deepEqual(world.records.get(foreign.uri), foreign);
  });
});


test('a chat preview of an unclaimed page says who made it, as the page will', async () => {
  const world = projectWorld({ textPublishing: true });
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: { format: DRAFT.format, project: { ...DRAFT.project, unclaimed: true } } }));
    assert.equal(preview.attribution, `Fictional Neighbours Network made this page. ${DRAFT.project.name} hasn't claimed it.`);
    assert.ok(preview.approvalId);
    const claimed = payload(await call(base, 'project_publish', { draft: { format: DRAFT.format, project: DRAFT.project } }));
    assert.equal(claimed.attribution, undefined);
  });
});

test('the confirmation names the app that prepared it, and each result says it has been told', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const open = (id) => fetch(`${base}/confirm/${id}`, { headers: { 'x-browser-did': OWNER } }).then((r) => r.text());
    const named = payload(await call(base, 'project_publish', { draft: DRAFT }));
    const page = await open(named.pendingId);
    assert.match(page, /<p class="prepared-by">Prepared by Fictional Agent<\/p>/);
    assert.match(page, /<p class="undo">Anyone can read this once it’s published\. You can change or remove it later\.<\/p>/);
    const cancelled = await (await post(base, named.pendingId, 'cancel')).text();
    assert.match(cancelled, /<p class="next-step">Fictional Agent has been told\. You can close this tab and go back to the chat\.<\/p>/);

    const unnamed = payload(await call(base, 'project_publish', { draft: DRAFT }, 'other-client'));
    assert.match(await open(unnamed.pendingId), /Prepared by your agent/);
    const requested = await (await post(base, unnamed.pendingId, 'changes_requested', 'Shorter summary, please.')).text();
    assert.match(requested, /Your agent has been told\. You can close this tab and go back to the chat\./);

    const approved = payload(await call(base, 'project_publish', { draft: DRAFT }));
    const done = await post(base, approved.pendingId);
    assert.equal(done.status, 200);
    assert.match(await done.text(), /Fictional Agent has been told\./);
  });
});

test('form errors link back to the change and refuse a foreign page by name', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const { pendingId } = payload(await call(base, 'project_publish', { draft: DRAFT }));
    const back = `<a href="/confirm/${pendingId}">Back to the change</a>`;
    for (const [response, title] of [
      [await post(base, pendingId, 'changes_requested', '  '), 'Add a note'],
      [await post(base, pendingId, 'changes_requested', 'x'.repeat(1001)), 'Note too long'],
      [await post(base, pendingId, 'publish'), 'Choose an action'],
      [await post(base, pendingId, 'confirm', '', OWNER, 'https://evil.example.test'), 'This didn’t come from the confirmation page'],
    ]) {
      const html = await response.text();
      assert.ok(response.status >= 400 && response.status < 500, title);
      assert.ok(html.includes(`<h1>${title}</h1>`), title);
      assert.ok(html.includes(back), title);
      assert.doesNotMatch(html, /has been told/);
    }
    assert.equal(world.writes.length, 0);
  });
});

test('a flywheel draft says its kind, is headed as the app heads it, keeps its focus and is listed with it (#96)', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const draft = { ...DRAFT, theoryOfChange: { ...DRAFT.theoryOfChange, focus: 'flywheel' } };
    const preview = payload(await call(base, 'project_publish', { draft }));
    assert.equal(preview.theoryKind, 'flywheel');
    const html = await (await fetch(`${base}/confirm/${preview.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(html, /<h2>Flywheel: how each turn reinforces the next<\/h2>/);
    assert.doesNotMatch(html, /<h2>Theory of change<\/h2>/);
    assert.equal((await post(base, preview.pendingId)).status, 200);
    assert.equal(world.writes.find((w) => w.body.collection === THEORY).body.record.focus, 'flywheel');
    const [listed] = payload(await call(base, 'project_list')).projects;
    assert.equal(listed.theories[0].focus, 'flywheel');
  });
});

test('a theory without a focus is an impact theory in previews and lists (#96)', async () => {
  const world = projectWorld();
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.equal(preview.theoryKind, 'impact');
    const html = await (await fetch(`${base}/confirm/${preview.pendingId}`, { headers: { 'x-browser-did': OWNER } })).text();
    assert.match(html, /<h2>Theory of change<\/h2>/);
    await post(base, preview.pendingId);
    assert.equal(world.writes.find((w) => w.body.collection === THEORY).body.record.focus, undefined);
    assert.equal(payload(await call(base, 'project_list')).projects[0].theories[0].focus, 'impact');
  });
});
