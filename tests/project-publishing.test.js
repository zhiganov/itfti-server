import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PROJECT, THEORY } from '../src/rules/projects.js';
import { SCOPE } from '../src/rules/config.js';
import { projectWorld, withProjectServer, call, payload, post, OWNER, OTHER, KEY, THEORY_KEY, DRAFT, uri, publishedProject } from './project-helpers.js';

test('all five project tools require sign-in and expose browser-only approval', async () => {
  await withProjectServer(projectWorld(), async (base) => {
    for (const name of ['project_list', 'project_publish', 'project_unpublish', 'theory_unpublish', 'project_publish_wait']) {
      assert.equal((await call(base, name, {}, null)).status, 401, name);
    }
    const response = await call(base, 'project_publish', { draft: DRAFT });
    assert.equal(response.status, 200);
    assert.ok(payload(response).pendingId);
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

test('a failed theory offers a new browser approval that retries the theory alone', async () => {
  const world = projectWorld();
  world.state.failTheory = true;
  await withProjectServer(world, async (base) => {
    const preview = payload(await call(base, 'project_publish', { draft: DRAFT }));
    assert.equal((await post(base, preview.pendingId)).status, 502);
    const partial = payload(await call(base, 'project_publish_wait', { pendingId: preview.pendingId }));
    assert.equal(partial.status, 'partial');
    assert.ok(partial.retryConfirmUrl);
    const projectWrites = world.writes.filter((w) => w.body.collection === PROJECT).length;
    world.state.failTheory = false;
    assert.equal((await post(base, partial.retryPendingId)).status, 200);
    assert.equal(world.writes.filter((w) => w.body.collection === PROJECT).length, projectWrites);
    assert.equal(payload(await call(base, 'project_publish_wait', { pendingId: partial.retryPendingId })).status, 'approved');
  });
});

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

test('project_list reads paginated own records and groups only stated theories', async () => {
  const world = projectWorld();
  world.seed(PROJECT, KEY, publishedProject());
  for (let i = 0; i < 3; i++) world.seed(THEORY, `theory-${i}`, {
    ...DRAFT.theoryOfChange, $type: THEORY, view: i === 2 ? 'inferred' : 'stated',
    project: { uri: uri(PROJECT, KEY), cid: world.records.get(uri(PROJECT, KEY)).cid },
    createdAt: '2026-01-01T00:00:00Z',
  });
  await withProjectServer(world, async (base) => {
    const listed = payload(await call(base, 'project_list'));
    assert.equal(listed.projects[0].theories.length, 2);
    assert.ok(world.reads.some((u) => u.includes('cursor=2')));
    assert.equal(world.writes.length, 0);
  });
});

test('removal previews exact versions and leaves other readings alone', async () => {
  for (const includeTheories of [false, true]) {
    const world = projectWorld();
    const project = world.seed(PROJECT, KEY, publishedProject());
    const theory = { ...DRAFT.theoryOfChange, $type: THEORY, project: { uri: project.uri, cid: project.cid }, createdAt: '2026-01-01T00:00:00Z' };
    world.seed(THEORY, THEORY_KEY, theory);
    const reading = world.seed(THEORY, 'reading', { ...theory, view: 'inferred' });
    const foreign = world.seed(THEORY, 'foreign', { ...theory, view: 'inferred' }, OTHER);
    await withProjectServer(world, async (base) => {
      const preview = payload(await call(base, 'project_unpublish', { key: KEY, expectedCid: project.cid, includeTheories }));
      assert.equal(preview.deletions.length, includeTheories ? 2 : 1);
      assert.equal(world.writes.length, 0);
      assert.equal((await post(base, preview.pendingId)).status, 200);
      assert.equal(world.records.has(project.uri), false);
      assert.equal(world.records.has(uri(THEORY, THEORY_KEY)), !includeTheories);
      assert.equal(world.records.has(reading.uri), true);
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
