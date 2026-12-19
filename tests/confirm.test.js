import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/index.js';
import { validateRecord } from '../src/rules/profile.js';
import { createPending, MAX_PENDING_PER_DID } from '../src/confirm/pending.js';
import { confirmPage } from '../src/confirm/page.js';
import { did, listen, stubLogger, fakeStore, MCP_HEADERS } from './helpers.js';

const BASE = 'https://mcp.example.test';
const alice = did('a');
const bob = did('b');
const PDS = 'https://pds.example.test';
const REASON = 'Your profile changed since this was prepared. Ask your agent to prepare the update again.';

// A fake PDS-backed world: one repo per DID, a recording session, no network.
function world({ record = null, failWrite = false, mangleWrite = false, swapError = false, wrongSub = false, revokeOnRestore = false, textPublishing = false, beforeWrite, retainOnDelete = false } = {}) {
  const repo = new Map();
  if (record) repo.set(alice, { record, cid: 'cid-1' });
  let n = 1;
  const writes = [];
  const index = new Map();
  const logger = stubLogger();
  const clock = { t: 1_000_000 };
  const identity = {
    async resolveActor() { return alice; },
    async readIdentity() { return { handle: 'alice.example.test' }; },
    async readProfile(d) {
      await sessions.beforeRead?.();
      const r = repo.get(d);
      return r ? { did: d, handle: `${d === alice ? 'alice' : 'bob'}.example.test`, record: r.record, cid: r.cid, source: `${PDS}/xrpc/com.atproto.repo.getRecord?repo=${d}` } : null;
    },
  };
  identity.readTarget = async (d) => ({ record: null, cid: null, source: `${PDS}/xrpc/com.atproto.repo.getRecord?repo=${d}` });
  const profileIndex = {
    search: () => ({ profiles: [] }),
    get: (d) => index.get(d) ?? null,
    upsert: (e) => index.set(e.did, e),
    remove: (d) => index.delete(d),
  };
  const sessions = { destroyed: [] };
  const grants = new Map([['chat', 'grant-a'], ['other-chat', 'grant-b']]);
  const connections = new Map([
    ['tok-alice', { did: alice, clientId: 'c' }],
    ['tok-bob', { did: bob, clientId: 'c' }],
    ['tok-chat', { did: alice, clientId: 'chat' }],
    ['tok-other-chat', { did: alice, clientId: 'other-chat' }],
  ]);
  const auth = {
    router: (req, res, next) => next(),
    async verifyMcpToken(token) {
      const connection = connections.get(token);
      return connection && { ...connection, profileUpdateGrant: grants.get(connection.clientId) };
    },
    canPublishProfileUpdate: (ctx) => !!ctx.profileUpdateGrant && grants.get(ctx.clientId) === ctx.profileUpdateGrant,
    canPublishText: (ctx) => textPublishing && ctx.clientId === 'chat' && auth.canPublishProfileUpdate(ctx),
    async revokeProfileUpdates(ctx) {
      grants.delete(ctx.clientId);
      return true;
    },
    // The client "c" registered as Fictional Agent; "chat" registered without a name.
    clientName: (clientId) => clientId === 'c' ? 'Fictional Agent' : '',
    getBrowserSession: (req) => {
      const d = req.get('x-browser-did');
      return d ? { did: d } : null;
    },
    async restoreSession(d) {
      if (sessions.expired) return null;
      if (revokeOnRestore) grants.delete('chat');
      return {
        sub: wrongSub ? bob : d,
        async fetchHandler(path, init) {
          const body = JSON.parse(init.body);
          writes.push({ path, body });
          if (beforeWrite) await beforeWrite();
          if (failWrite) throw new Error('timeout');
          if (swapError) return new Response(JSON.stringify({ error: 'InvalidSwap' }), { status: 409 });
          if (path.endsWith('putRecord')) {
            repo.set(d, { record: mangleWrite ? { ...body.record, summary: 'tampered' } : body.record, cid: `cid-${++n}` });
            return new Response(JSON.stringify({ uri: `at://${d}/org.itfti.profile/self`, cid: `cid-${n}` }), { status: 200 });
          }
          if (!retainOnDelete) repo.delete(d);
          return new Response('{}', { status: 200 });
        },
      };
    },
    async signOut(d) { sessions.destroyed.push(d); return { remoteRevoked: true }; },
  };
  const pending = createPending({ store: fakeStore(), now: () => clock.t });
  const app = createApp({ identity, profileIndex, auth, publicBaseUrl: BASE, logger, pending });
  return { app, repo, writes, index, logger, clock, pending, sessions };
}

async function withServer(app, fn) {
  const server = await listen(app);
  try { await fn(`http://127.0.0.1:${server.address().port}`); } finally { await new Promise((r) => server.close(r)); }
}
const call = (base, name, args = {}, token = 'tok-alice') =>
  fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...MCP_HEADERS, authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }).then((r) => r.json());
const payload = (j) => JSON.parse(j.result.content[0].text);
const idOf = (confirmUrl) => confirmUrl.split('/confirm/')[1];
const get = (base, id, headers = {}) => fetch(`${base}/confirm/${id}`, { redirect: 'manual', headers });
const post = (base, id, { decision = 'confirm', headers = {}, signal } = {}) =>
  fetch(`${base}/confirm/${id}`, {
    method: 'POST',
    redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded', origin: BASE, 'x-browser-did': alice, ...headers },
    body: `decision=${decision}`,
    signal,
  });

const existing = { $type: 'org.itfti.profile', summary: 'Old summary', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-02T00:00:00.000Z' };

async function prepared(base, changes = { summary: 'New summary' }) {
  return payload(await call(base, 'profile_prepare_update', { changes }));
}
async function publishPending(base, changes) {
  const p = await prepared(base, changes);
  const r = payload(await call(base, 'profile_publish', { candidate: p.candidate, expectedCid: p.expectedCid }));
  return { p, id: idOf(r.confirmUrl), r };
}

test('tools/list advertises the profile and project approval tools', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const j = await (await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS, authorization: 'Bearer tok-alice' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) })).json();
    const tools = Object.fromEntries(j.result.tools.map((t) => [t.name, t]));
    assert.deepEqual(Object.keys(tools).sort(), [
      'contribution_list', 'contribution_publish', 'contribution_unpublish',
      'funding_list', 'funding_publish', 'funding_unpublish',
      'guild_get', 'guild_publish', 'guild_unpublish',
      'notifications_list',
      'profile_confirm_removal', 'profile_get', 'profile_prepare_update', 'profile_publish', 'profile_publish_update',
      'profile_revoke_publishing', 'profile_search', 'profile_sign_out', 'profile_unpublish',
      'project_confirm', 'project_contributors', 'project_get', 'project_list', 'project_move', 'project_offer', 'project_publish', 'project_publish_wait', 'project_readings', 'project_unpublish',
      'support_end', 'support_publish', 'support_unpublish', 'theory_unpublish',
    ]);
    assert.equal(tools.profile_prepare_update.annotations.readOnlyHint, true);
    for (const n of ['profile_publish', 'profile_publish_update', 'profile_unpublish', 'profile_confirm_removal']) {
      assert.equal(tools[n].annotations.readOnlyHint, false);
      assert.equal(tools[n].annotations.destructiveHint, true);
    }
    assert.equal(tools.profile_sign_out.annotations.readOnlyHint, false);
    for (const n of ['project_publish', 'project_unpublish', 'theory_unpublish', 'project_offer', 'project_move', 'project_contributors', 'project_readings']) {
      assert.equal(tools[n].annotations.readOnlyHint, false);
      assert.match(tools[n].description, /approve in their browser/);
    }
    assert.equal(tools.project_publish_wait.annotations.readOnlyHint, true);
    // The approved titles for the people and reconstructions a page lists (#88).
    assert.deepEqual(tools.project_contributors.annotations, { title: "Change a project's contributors", readOnlyHint: false, destructiveHint: false });
    assert.deepEqual(tools.project_readings.annotations, { title: 'Choose reconstructions to show', readOnlyHint: false, destructiveHint: false });
    assert.deepEqual(tools.notifications_list.annotations, { title: 'Your notifications', readOnlyHint: true, destructiveHint: false });
    assert.match(tools.notifications_list.description, /kept on their device only/);
    // The guild tools' approved titles and hints (#84).
    const guildHints = {
      guild_get: ['Read a guild', true, false], guild_publish: ['Publish a guild', false, false], guild_unpublish: ['Remove a guild', false, true],
      support_publish: ['Publish a support', false, false], support_end: ['End a support', false, false], support_unpublish: ['Remove a support', false, true],
    };
    for (const [n, [title, readOnlyHint, destructiveHint]] of Object.entries(guildHints)) {
      assert.deepEqual(tools[n].annotations, { title, readOnlyHint, destructiveHint }, n);
      // One-sided: a support never says the project is part of the guild or approved it.
      assert.doesNotMatch(tools[n].description, /part of|approved by/i, n);
    }
    for (const n of ['profile_unpublish', 'project_unpublish', 'theory_unpublish', 'funding_unpublish', 'contribution_unpublish', 'project_move', 'project_confirm']) {
      assert.equal(tools[n].annotations.destructiveHint, true, n);
    }
    // Every tool tells ChatGPT it needs OAuth sign-in, and which scopes (OpenAI Apps SDK).
    const scopes = (...collections) => ['atproto', ...collections.map((c) => `repo:org.itfti.${c}`)];
    const expected = {
      profile_get: scopes(), profile_search: scopes(), project_get: scopes(),
      profile_prepare_update: scopes('profile'), profile_publish_update: scopes('profile'), profile_publish: scopes('profile'),
      profile_unpublish: scopes('profile'), profile_confirm_removal: scopes('profile'),
      profile_revoke_publishing: scopes(), profile_sign_out: scopes(),
      project_list: scopes(), funding_list: scopes(), contribution_list: scopes(), notifications_list: scopes(), project_publish_wait: scopes(),
      project_publish: scopes('project', 'theoryOfChange', 'funding', 'group', 'supports'), project_unpublish: scopes('project', 'theoryOfChange'),
      theory_unpublish: scopes('project', 'theoryOfChange', 'group', 'supports'), project_offer: scopes('project', 'theoryOfChange'),
      project_move: scopes('project', 'theoryOfChange', 'funding'),
      project_contributors: scopes('project', 'theoryOfChange'), project_readings: scopes('project', 'theoryOfChange'),
      funding_publish: scopes('project', 'theoryOfChange', 'funding'), funding_unpublish: scopes('project', 'theoryOfChange', 'funding'),
      contribution_publish: scopes('contribution'), contribution_unpublish: scopes('contribution'),
      project_confirm: scopes('project', 'theoryOfChange', 'funding', 'contribution', 'group', 'supports'),
      guild_get: scopes(), guild_publish: scopes('group', 'supports'), guild_unpublish: scopes('group', 'supports'),
      support_publish: scopes('group', 'supports'), support_end: scopes('group', 'supports'), support_unpublish: scopes('group', 'supports'),
    };
    for (const [name, tool] of Object.entries(tools)) {
      const securitySchemes = [{ type: 'oauth2', scopes: expected[name] }];
      assert.deepEqual(tool.securitySchemes, securitySchemes, name);
      assert.deepEqual(tool._meta, { securitySchemes }, name);
      assert.equal('scopes' in tool, false, name);
      // Every tool has a title and both hints (the Claude directory checklist).
      assert.equal(typeof tool.title, 'string', name);
      assert.equal(tool.annotations.title, tool.title, name);
      assert.equal(typeof tool.annotations.readOnlyHint, 'boolean', name);
      assert.equal(typeof tool.annotations.destructiveHint, 'boolean', name);
      if (tool.annotations.readOnlyHint) assert.equal(tool.annotations.destructiveHint, false, name);
      assert.equal('handler' in tool, false, name);
    }
  });
});

test('account tools require sign-in', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    for (const name of ['profile_prepare_update', 'profile_publish', 'profile_publish_update', 'profile_unpublish', 'profile_confirm_removal', 'profile_revoke_publishing', 'profile_sign_out']) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', headers: { 'content-type': 'application/json', ...MCP_HEADERS }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: {} } }) });
      assert.equal(r.status, 401, name);
    }
  });
});

test('prepare_update returns candidate, diff and expectedCid and writes nothing', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const p = await prepared(base, { summary: 'New summary', areas: ['Repair'] });
    assert.equal(p.expectedCid, 'cid-1');
    assert.equal(p.candidate.summary, 'New summary');
    assert.deepEqual(p.candidate.areas, ['repair']);
    assert.deepEqual(p.diff.map((d) => d.field).sort(), ['areas', 'summary']);
    assert.deepEqual(p.diff.find((d) => d.field === 'summary'), { field: 'summary', before: 'Old summary', after: 'New summary' });
    assert.deepEqual(p.diff.find((d) => d.field === 'areas').after, ['repair']);
    assert.equal(w.writes.length, 0);
  });
});

test('prepare_update preserves omitted legacy areas and normalizes only explicit area changes', async () => {
  const areas = Object.freeze(['Access to services', 'ACCESS TO SERVICES', 'Cafe\u0301']);
  const record = Object.freeze({ ...existing, areas });
  const w = world({ record });
  await withServer(w.app, async (base) => {
    const summaryOnly = await prepared(base, { summary: 'A summary-only edit' });
    assert.deepEqual(summaryOnly.candidate.areas, areas);
    assert.deepEqual(summaryOnly.diff.map((change) => change.field), ['summary']);
    const explicit = await prepared(base, { areas: [' ACCESS \n TO SERVICES ', 'access to services'] });
    assert.deepEqual(explicit.candidate.areas, ['access to services']);
    assert.deepEqual(explicit.diff.find((change) => change.field === 'areas'), {
      field: 'areas', before: areas, after: ['access to services'],
    });
    const cleared = await prepared(base, { areas: [] });
    assert.equal(Object.hasOwn(cleared.candidate, 'areas'), false);
    assert.deepEqual(w.repo.get(alice).record, record);
    assert.equal(w.writes.length, 0);
  });
});

test('omitted legacy tags are not flattened or case-folded before validation', async () => {
  for (const area of ['a\nb\nc\nd\ne\nf\ng\nh\ni', (`İ${'\u0300'.repeat(4)}`).repeat(80)]) {
    const record = { ...existing, areas: [area] };
    assert.equal(validateRecord(record), record);
    const w = world({ record });
    await withServer(w.app, async (base) => {
      const draft = await prepared(base, { summary: 'Keep the old areas' });
      assert.deepEqual(draft.candidate.areas, [area]);
      assert.deepEqual(draft.diff.map((change) => change.field), ['summary']);
      assert.deepEqual(w.repo.get(alice).record, record);
      assert.equal(w.writes.length, 0);
    });
  }
});

test('initialize tells the client to ask for approval of the exact draft', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const hello = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...MCP_HEADERS, authorization: 'Bearer tok-alice' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize' }),
    });
    const { result } = await hello.json();
    assert.match(result.instructions, /exact field-level diff/);
    assert.match(result.instructions, /explicitly approve that draft/);
  });
});

test('chat publishing uses the exact draft once, on the connection that prepared it', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    assert.equal((await prepared(base)).updateId, undefined, 'an existing sign-in without opt-in gets no update ID');
    const changes = { summary: 'Reviewed summary' };
    const p = payload(await call(base, 'profile_prepare_update', { changes }, 'tok-chat'));
    assert.equal(p.profile.handle, 'alice.example.test');
    assert.deepEqual(p.diff, [{ field: 'summary', before: 'Old summary', after: changes.summary }]);
    assert.match(p.updateId, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(w.writes.length, 0);

    const wrong = await call(base, 'profile_publish_update', { updateId: p.updateId }, 'tok-other-chat');
    assert.match(wrong.result.content[0].text, /unavailable for this connection/);
    const ungranted = await call(base, 'profile_publish_update', { updateId: p.updateId });
    assert.match(ungranted.result.content[0].text, /cannot publish from chat/);
    assert.equal(w.writes.length, 0);

    const result = payload(await call(base, 'profile_publish_update', {
      updateId: p.updateId, candidate: { summary: 'Unreviewed replacement' },
    }, 'tok-chat'));
    assert.deepEqual(result, { published: true, cid: 'cid-2', profileUrl: p.profile.url });
    assert.deepEqual(w.writes[0].body.record, p.candidate);
    assert.equal(w.writes[0].body.swapRecord, p.expectedCid);
    assert.equal(w.index.get(alice).cid, result.cid);

    const replay = await call(base, 'profile_publish_update', { updateId: p.updateId }, 'tok-chat');
    assert.equal(replay.result.isError, true);
    assert.equal(w.writes.length, 1);
  });
});

test('legacy profile grants cannot publish a first record, a stale revision or after revocation', async (t) => {
  await t.test('first publication needs the wider text grant', async () => {
    const w = world();
    await withServer(w.app, async (base) => {
      const p = payload(await call(base, 'profile_prepare_update', { changes: { summary: 'First summary' } }, 'tok-chat'));
      assert.equal(p.expectedCid, null);
      assert.equal(p.updateId, undefined);
      assert.equal(w.writes.length, 0);
    });
  });
  await t.test('stale draft is refused before a write', async () => {
    const w = world({ record: existing });
    await withServer(w.app, async (base) => {
      const p = payload(await call(base, 'profile_prepare_update', { changes: { summary: 'New summary' } }, 'tok-chat'));
      w.repo.set(alice, { record: existing, cid: 'changed' });
      const rejected = await call(base, 'profile_publish_update', { updateId: p.updateId }, 'tok-chat');
      assert.match(rejected.result.content[0].text, /changed since you reviewed it/);
      assert.equal(w.writes.length, 0);
    });
  });
  await t.test('revocation keeps preparation available but disables publishing', async () => {
    const w = world({ record: existing });
    await withServer(w.app, async (base) => {
      const changes = { summary: 'New summary' };
      const p = payload(await call(base, 'profile_prepare_update', { changes }, 'tok-chat'));
      assert.deepEqual(payload(await call(base, 'profile_revoke_publishing', {}, 'tok-chat')), { publishingRevoked: true });
      const rejected = await call(base, 'profile_publish_update', { updateId: p.updateId }, 'tok-chat');
      assert.match(rejected.result.content[0].text, /cannot publish from chat/);
      assert.equal(payload(await call(base, 'profile_prepare_update', { changes }, 'tok-chat')).updateId, undefined);
      assert.equal(w.writes.length, 0);
    });
  });
  await t.test('a grant revoked while restoring the session cannot write', async () => {
    const w = world({ record: existing, revokeOnRestore: true });
    await withServer(w.app, async (base) => {
      const p = payload(await call(base, 'profile_prepare_update', { changes: { summary: 'New summary' } }, 'tok-chat'));
      const rejected = await call(base, 'profile_publish_update', { updateId: p.updateId }, 'tok-chat');
      assert.match(rejected.result.content[0].text, /cannot publish from chat/);
      assert.equal(w.writes.length, 0);
    });
  });
});

test('text publishing prepares and confirms a first profile and its removal in chat', async () => {
  const w = world({ textPublishing: true });
  await withServer(w.app, async (base) => {
    const first = payload(await call(base, 'profile_prepare_update', { changes: { summary: 'First summary' } }, 'tok-chat'));
    assert.equal(first.profile.handle, 'alice.example.test');
    assert.equal(first.expectedCid, null);
    assert.ok(first.updateId);
    assert.equal(w.writes.length, 0);
    const published = payload(await call(base, 'profile_publish_update', { updateId: first.updateId }, 'tok-chat'));
    assert.equal(published.published, true);
    assert.equal(w.writes[0].body.swapRecord, null);

    const removal = payload(await call(base, 'profile_unpublish', { expectedCid: published.cid }, 'tok-chat'));
    assert.ok(removal.approvalId);
    assert.equal(removal.confirmUrl, undefined);
    assert.deepEqual(removal.diff.find((item) => item.field === 'summary'), { field: 'summary', before: 'First summary', after: null });
    assert.equal(w.writes.length, 1);
    assert.equal((await call(base, 'profile_publish_update', { updateId: removal.approvalId }, 'tok-chat')).result.isError, true);
    assert.equal((await call(base, 'profile_confirm_removal', { approvalId: removal.approvalId }, 'tok-other-chat')).result.isError, true);
    assert.equal(w.writes.length, 1);
    assert.deepEqual(payload(await call(base, 'profile_confirm_removal', { approvalId: removal.approvalId }, 'tok-chat')), { unpublished: true });
    assert.equal(w.writes[1].body.swapRecord, published.cid);
    assert.equal(w.index.has(alice), false);
  });
});

test('prepare_update for a new profile has expectedCid null; bad changes are refused with the app message', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const p = await prepared(base);
    assert.equal(p.expectedCid, null);
    const bad = await call(base, 'profile_prepare_update', { changes: { nonsense: 1 } });
    assert.equal(bad.result.isError, true);
    assert.match(bad.result.content[0].text, /unsupported field: nonsense/);
    assert.equal(w.writes.length, 0);
  });
});

test('publish and unpublish tools return a confirmUrl and never write, with or without approved', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const p = await prepared(base);
    for (const extra of [{}, { approved: true }]) {
      const r = payload(await call(base, 'profile_publish', { candidate: p.candidate, expectedCid: p.expectedCid, ...extra }));
      assert.match(r.confirmUrl, new RegExp(`^${BASE}/confirm/[A-Za-z0-9_-]{43}$`));
      assert.ok(Date.parse(r.expiresAt) > 0);
      const u = payload(await call(base, 'profile_unpublish', { expectedCid: 'cid-1', ...extra }));
      assert.match(u.confirmUrl, /\/confirm\//);
    }
    assert.equal(w.writes.length, 0);
    const bad = await call(base, 'profile_publish', { candidate: { $type: 'org.itfti.profile', summary: '' }, expectedCid: null });
    assert.equal(bad.result.isError, true);
  });
});

test('GET confirm without a browser session redirects to login', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await get(base, id);
    assert.equal(r.status, 302);
    assert.equal(r.headers.get('location'), `/auth/login?return=/confirm/${id}`);
  });
});

test('an expired Bluesky session offers sign-in and leaves the change available for review', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    w.sessions.expired = true;
    const refused = await post(base, id);
    assert.equal(refused.status, 401);
    assert.ok((await refused.text()).includes(`href="/auth/login?return=/confirm/${id}">Sign in`));
    assert.equal(w.writes.length, 0);
    w.sessions.expired = false;
    assert.equal((await get(base, id, { 'x-browser-did': alice })).status, 200);
    assert.equal((await post(base, id)).status, 200);
    assert.equal(w.writes.length, 1);
  });
});

test('an invalid confirmation ID returns a real error page even without a session', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const response = await post(base, 'invalid-id', { headers: { 'x-browser-did': '' } });
    assert.equal(response.status, 404);
    assert.match(await response.text(), /Link not found/);
    assert.equal(w.writes.length, 0);
  });
});

test('signing out during the confirmation read cancels the pending write', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    w.sessions.beforeRead = () => {
      w.sessions.expired = true;
      w.pending.removeAll(alice);
    };
    assert.equal((await post(base, id)).status, 404);
    assert.equal(w.writes.length, 0);
  });
});

for (const unreadable of [false, true]) {
  test(`a duplicate confirmation with a ${unreadable ? 'failed' : 'stale'} read reports the action was used`, { timeout: 4000 }, async () => {
    const w = world({ record: existing });
    await withServer(w.app, async (base) => {
      const { id } = await publishPending(base);
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      w.sessions.beforeRead = async () => {
        delete w.sessions.beforeRead;
        entered.resolve();
        await release.promise;
        if (unreadable) throw new Error('fictional source read failed');
      };

      const waiting = post(base, id, { signal: AbortSignal.timeout(3000) });
      try {
        await Promise.race([entered.promise, waiting.then(() => assert.fail('the confirmation did not reach the read'))]);
        const published = await post(base, id, { signal: AbortSignal.timeout(2000) });
        assert.equal(published.status, 200);
        assert.match(await published.text(), /Profile published/);
      } finally {
        release.resolve();
      }
      const duplicate = await waiting;
      assert.equal(duplicate.status, 404);
      assert.match(await duplicate.text(), /expired or was already used/);
      assert.equal(w.writes.length, 1);
    });
  });
}

test('GET confirm for a different account shows no form', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await get(base, id, { 'x-browser-did': bob });
    const html = await r.text();
    assert.match(html, /signed in as a different account/i);
    assert.doesNotMatch(html, /<form/i);
    assert.match(html, new RegExp(`<a href="/auth/login\\?return=/confirm/${id}">Sign in with a different account</a>`));
  });
});

test('GET confirm shows account, PDS, CID, candidate and diff, escaped, with a strict CSP', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base, { summary: '<script>alert(1)</script> & more' });
    const r = await get(base, id, { 'x-browser-did': alice });
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy'), /form-action 'self'/);
    assert.match(html, /Account: <strong>@alice\.example\.test<\/strong>/);
    const audit = html.slice(html.indexOf('<details class="exact-record">'));
    assert.ok(audit.includes(PDS));
    assert.ok(audit.includes('cid-1'));
    assert.ok(!html.includes('<script>alert(1)'));
    assert.ok(html.includes('&lt;script&gt;alert(1)'));
    assert.match(html, /Old summary/);
    assert.match(html, /<form class="decision" method="POST"/);
    assert.match(html, /value="confirm">Publish profile/);
    assert.match(html, /value="cancel" class="deny">Cancel/);
  });
});

test('POST with a foreign Origin is refused and the id survives', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id, { headers: { origin: 'https://evil.example' } });
    assert.equal(r.status, 403);
    assert.equal(w.writes.length, 0);
    assert.ok(w.pending.peek(id));
  });
});

test('POST from a different account is refused and does not consume the id', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id, { headers: { 'x-browser-did': bob } });
    assert.equal(r.status, 403);
    assert.equal(w.writes.length, 0);
    assert.ok(w.pending.peek(id));
    const html = await r.text();
    assert.doesNotMatch(html, /<form/i);
    assert.match(html, new RegExp(`<a href="/auth/login\\?return=/confirm/${id}">Sign in with a different account</a>`));
  });
});

test('POST without a browser session is refused', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await fetch(`${base}/confirm/${id}`, { method: 'POST', redirect: 'manual', headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=confirm' });
    assert.equal(r.status, 401);
    assert.equal(r.headers.get('location'), null);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.ok(html.includes(`href="/auth/login?return=/confirm/${id}">Sign in`));
    assert.doesNotMatch(html, /<form/i);
    assert.equal(w.writes.length, 0);
    assert.ok(w.pending.peek(id));
  });
});

test('opening a confirmation more than once leaves it available for approval', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    for (let view = 0; view < 2; view++) {
      const response = await get(base, id, { 'x-browser-did': alice });
      assert.equal(response.status, 200);
      assert.match(await response.text(), /value="confirm">Publish profile/);
      assert.equal(w.writes.length, 0);
    }
    assert.equal((await post(base, id)).status, 200);
    assert.equal(w.writes.length, 1);
  });
});

test('two overlapping confirmations send just one account write', { timeout: 2000 }, async () => {
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const w = world({
    record: existing,
    beforeWrite: () => {
      started.resolve();
      return release.promise;
    },
  });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const first = post(base, id, { signal: AbortSignal.timeout(1500) });
    try {
      await Promise.race([started.promise, first.then(() => assert.fail('the first confirmation did not attempt a write'))]);
      const second = await post(base, id, { signal: AbortSignal.timeout(1000) });
      assert.equal(second.status, 404);
      assert.equal(w.writes.length, 1);
    } finally {
      release.resolve();
      assert.equal((await first).status, 200);
    }
  });
});

test('successful publish writes once with swapRecord, reads back and updates the index', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { p, id } = await publishPending(base);
    const r = await post(base, id);
    const html = await r.text();
    assert.equal(r.status, 200);
    assert.match(html, /published/i);
    assert.equal(w.writes.length, 1);
    assert.match(w.writes[0].path, /putRecord$/);
    assert.equal(w.writes[0].body.swapRecord, 'cid-1');
    assert.deepEqual(w.writes[0].body.record, p.candidate);
    assert.equal(w.index.get(alice).record.summary, 'New summary');
    assert.equal(w.index.get(alice).cid, 'cid-2');
    const again = await post(base, id);
    assert.equal(w.writes.length, 1);
    assert.match(await again.text(), /expired or was already used/i);
  });
});

test('first publish uses swapRecord null', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    await post(base, id);
    assert.equal(w.writes.length, 1);
    assert.equal(w.writes[0].body.swapRecord, null);
  });
});

test('successful unpublish deletes with swapRecord and removes the profile from the index', async () => {
  const w = world({ record: existing });
  w.index.set(alice, { did: alice });
  await withServer(w.app, async (base) => {
    const u = payload(await call(base, 'profile_unpublish', { expectedCid: 'cid-1' }));
    const id = idOf(u.confirmUrl);
    const page = await (await get(base, id, { 'x-browser-did': alice })).text();
    assert.match(page, /remove/i);
    const r = await post(base, id);
    assert.equal(r.status, 200);
    assert.equal(w.writes.length, 1);
    assert.match(w.writes[0].path, /deleteRecord$/);
    assert.equal(w.writes[0].body.swapRecord, 'cid-1');
    assert.equal(w.index.has(alice), false);
  });
});

test('a profile still present after unpublish is retained in the index and reported', async () => {
  const w = world({ record: existing, retainOnDelete: true });
  await withServer(w.app, async (base) => {
    const { confirmUrl } = payload(await call(base, 'profile_unpublish', { expectedCid: 'cid-1' }));
    const response = await post(base, idOf(confirmUrl));
    assert.equal(response.status, 502);
    assert.match(await response.text(), /still appears in your account/);
    assert.equal(w.writes.length, 1);
    assert.deepEqual(w.index.get(alice).record, existing);
  });
});

test('an expired id is refused with no write', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    w.clock.t += 10 * 60 * 1000 + 1;
    const g = await (await get(base, id, { 'x-browser-did': alice })).text();
    assert.match(g, /expired or was already used/i);
    assert.doesNotMatch(g, /<form/i);
    const r = await post(base, id);
    assert.match(await r.text(), /expired or was already used/i);
    assert.equal(w.writes.length, 0);
  });
});

test('a CID mismatch asks for a fresh prepare and writes nothing', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    w.repo.set(alice, { record: { ...existing, summary: 'Edited elsewhere' }, cid: 'cid-other' });
    const g = await (await get(base, id, { 'x-browser-did': alice })).text();
    assert.ok(g.includes(REASON));
    assert.doesNotMatch(g, /<form/i);
    const r = await post(base, id);
    assert.ok((await r.text()).includes(REASON));
    assert.equal(w.writes.length, 0);
  });
});

test('an uncertain write shows the reload message and is not retried', async () => {
  const w = world({ record: existing, failWrite: true });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id);
    const html = await r.text();
    assert.match(html, /Check your profile before trying again/);
    assert.match(html, /unknown/i);
    assert.equal(w.writes.length, 1);
    const again = await post(base, id);
    assert.equal(w.writes.length, 1);
    assert.match(await again.text(), /expired or was already used/i);
    assert.equal(w.index.size, 0);
  });
});

test('a read-back that differs from the candidate is reported as a failure', async () => {
  const w = world({ record: existing, mangleWrite: true });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id);
    const html = await r.text();
    assert.match(html, /does not match/i);
    assert.match(html, /Check your profile/);
  });
});

test('cancel consumes the id and writes nothing', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id, { decision: 'cancel' });
    assert.match(await r.text(), /cancel/i);
    assert.equal(w.writes.length, 0);
    assert.equal(w.pending.peek(id), null);
  });
});

test('pending ids are 32 random bytes, single use, and capped per DID', () => {
  const clock = { t: 0 };
  const p = createPending({ store: fakeStore(), now: () => clock.t });
  const first = p.create({ did: alice, action: 'unpublish', expectedCid: 'x' });
  assert.equal(Buffer.from(first.id, 'base64url').length, 32);
  for (let i = 0; i < MAX_PENDING_PER_DID; i++) {
    clock.t += 1;
    p.create({ did: alice, action: 'unpublish', expectedCid: 'x' });
  }
  assert.equal(p.peek(first.id), null, 'oldest dropped');
  const other = p.create({ did: bob, action: 'unpublish', expectedCid: 'x' });
  assert.ok(p.take(other.id));
  assert.equal(p.take(other.id), null);
});

test('sign_out revokes via auth, drops pending actions and reports success', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = payload(await call(base, 'profile_sign_out'));
    assert.equal(r.signedOut, true);
    assert.deepEqual(w.sessions.destroyed, [alice]);
    assert.equal(w.pending.peek(id), null);
  });
});

test('logs carry no confirm id or token', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    await post(base, id);
    const all = Object.values(w.logger.logs).flat().join('\n');
    assert.ok(!all.includes(id));
    assert.ok(!all.includes('tok-alice'));
  });
});

test('a first-publish confirm page names the account server', async () => {
  const w = world();
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const html = await (await get(base, id, { 'x-browser-did': alice })).text();
    assert.ok(html.includes(PDS));
    assert.doesNotMatch(html, /Not known/);
  });
});

test('an InvalidSwap at write time shows the prepare-again message and is not retried', async () => {
  const w = world({ record: existing, swapError: true });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const html = await (await post(base, id)).text();
    assert.ok(html.includes(REASON));
    assert.equal(w.writes.length, 1);
  });
});

test('a restored session for another account is refused with no write', async () => {
  const w = world({ record: existing, wrongSub: true });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const r = await post(base, id);
    assert.equal(r.status, 403);
    assert.equal(w.writes.length, 0);
  });
});

test('every confirmation page links to the source code', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const link = '<a href="https://github.com/zhiganov/itfti-server">Source code</a>';
    const { id } = await publishPending(base);
    const asAlice = await get(base, id, { 'x-browser-did': alice });
    assert.match(asAlice.headers.get('content-security-policy'), /default-src 'none'/);
    assert.ok((await asAlice.text()).includes(link), 'confirm page');
    assert.ok((await (await get(base, id, { 'x-browser-did': bob })).text()).includes(link), 'different account page');
    assert.ok((await (await get(base, 'nope')).text()).includes(link), 'not found page');
    const noSession = await fetch(`${base}/confirm/${id}`, { method: 'POST', redirect: 'manual', headers: { origin: BASE, 'content-type': 'application/x-www-form-urlencoded' }, body: 'decision=confirm' });
    assert.ok((await noSession.text()).includes(link), 'sign-in link page');
    assert.ok((await (await post(base, id, { decision: 'cancel' })).text()).includes(link), 'result page');
  });
});

const existingFull = {
  ...existing,
  areas: ['repair and reuse'],
  supportProfile: 'https://example.org/support',
  badge: 'https://example.org/card.html',
  reports: [{ id: 'repair-guide', title: 'What changed after the repair guide', url: 'https://example.org/reports/repair-guide', revision: 'v1.0', provenance: 'self-report', state: 'current' }],
};

test('the profile confirmation reads like the project page: h1, the app, a preview, plain changes, then the exact record', async () => {
  const w = world({ record: existingFull });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base, { summary: 'New summary', areas: ['repair and reuse', 'open tools'] });
    const html = await (await get(base, id, { 'x-browser-did': alice })).text();
    const visible = html.slice(0, html.indexOf('<details class="exact-record">'));
    assert.match(html, /<main>\n<h1>Publish your ItFtI profile<\/h1>/);
    assert.match(html, /<title>Publish your ItFtI profile<\/title>/);
    assert.match(html, /<link rel="stylesheet" href="\/assets\/itfti-sign-in\/sign-in\.css">/);
    assert.doesNotMatch(html, /<style|border-radius|system-ui|#1c1917/);
    assert.match(visible, /<p class="prepared-by">Prepared by Fictional Agent<\/p>/);
    assert.match(visible, /<p class="expiry">This link (expires in \d+ minutes?, at|expired at) \d\d:\d\d UTC\.<\/p>/);
    assert.match(visible, /<h2>This is how it will read<\/h2>/);
    assert.match(visible, /<p class="profile-summary multiline">New summary<\/p>/);
    assert.match(visible, /<li>open tools<\/li>/);
    assert.match(visible, /<h3>Reports &amp; learning<\/h3>/);
    assert.match(visible, /href="https:\/\/example\.org\/reports\/repair-guide"[^>]*>What changed after the repair guide<\/a>/);
    assert.match(visible, /<h3>How people can support your work<\/h3>/);
    assert.match(visible, /<h3>Impact-card URL<\/h3>/);
    assert.match(visible, /<h2>What changes<\/h2>/);
    assert.match(visible, /<h3>What are you working on\?<\/h3><div class="change-values"><div><h4>Before<\/h4><p class="multiline">Old summary<\/p><\/div><div><h4>After<\/h4><p class="multiline">New summary<\/p>/);
    assert.match(visible, /<h3>Areas of impact<\/h3><div class="change-values">/);
    assert.doesNotMatch(visible, /<pre>|cid-1|Account server|Current version|\d{4}-\d\d-\d\dT/);
    assert.ok(visible.indexOf('<p class="undo">Anyone can read this once it’s published. You can change or remove it later.</p>') < visible.indexOf('value="confirm"'));
    assert.match(visible, /value="confirm">Publish profile<\/button>/);
    assert.match(visible, /value="cancel" class="deny">Cancel<\/button>/);
    const audit = html.slice(html.indexOf('<details class="exact-record">'));
    assert.match(audit, /^<details class="exact-record"><summary>Exact record<\/summary>/);
    assert.doesNotMatch(html, /<details[^>]*\bopen\b/);
    assert.match(audit, /<dt>Account server<\/dt><dd>https:\/\/pds\.example\.test<\/dd>/);
    assert.match(audit, /<dt>Current version<\/dt><dd>cid-1<\/dd>/);
    assert.match(audit, /&quot;summary&quot;: &quot;New summary&quot;/);
  });
});

test('a profile removal shows the current profile, says what removal does, and names an unnamed app as your agent', async () => {
  const w = world({ record: existingFull });
  await withServer(w.app, async (base) => {
    const r = payload(await call(base, 'profile_unpublish', { expectedCid: 'cid-1' }, 'tok-chat'));
    const html = await (await get(base, idOf(r.confirmUrl), { 'x-browser-did': alice })).text();
    assert.match(html, /<h1>Remove your ItFtI profile<\/h1>/);
    assert.match(html, /Prepared by your agent/);
    assert.match(html, /<p class="profile-summary multiline">Old summary<\/p>/);
    assert.match(html, /<p class="undo">This deletes the record from your account, and links to it stop working\. Your agent can publish it again from a draft\.<\/p>/);
    assert.match(html, /value="confirm">Remove profile<\/button>/);
    assert.doesNotMatch(html, /What changes|Anyone can read this/);
  });
});

test('a published profile links to it, and the profile pages never claim the app was told', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const html = await (await post(base, id)).text();
    assert.match(html, /<h1>Profile published<\/h1>/);
    // The handle was just read back, so the link uses it (itfti-website#163).
    assert.ok(html.includes('<a href="https://app.itfti.org/profile/alice.example.test">See your profile</a>'));
    // The profile flow has no wait tool: the app learns the outcome only by reading the profile.
    assert.doesNotMatch(html, /has been told/);
    const cancelled = await (await post(base, (await publishPending(base)).id, { decision: 'cancel' })).text();
    assert.doesNotMatch(cancelled, /has been told|See your profile/);
  });
});

test('profile form errors link back to the change', async () => {
  const w = world({ record: existing });
  await withServer(w.app, async (base) => {
    const { id } = await publishPending(base);
    const foreign = await post(base, id, { headers: { origin: 'https://evil.example' } });
    const refused = await foreign.text();
    assert.equal(foreign.status, 403);
    assert.match(refused, /<h1>This didn’t come from the confirmation page<\/h1>/);
    assert.match(refused, /This request did not come from the confirmation page\. Nothing was changed\./);
    assert.ok(refused.includes(`<a href="/confirm/${id}">Back to the change</a>`));
    const unknown = await post(base, id, { decision: 'maybe' });
    assert.equal(unknown.status, 400);
    const choose = await unknown.text();
    assert.match(choose, /<h1>Choose an action<\/h1>/);
    assert.ok(choose.includes(`<a href="/confirm/${id}">Back to the change</a>`));
    assert.ok(w.pending.peek(id), 'neither error uses up the link');
    const bad = await (await post(base, 'not-an-id', { headers: { origin: 'https://evil.example' } })).text();
    assert.doesNotMatch(bad, /Back to the change/);
  });
});

test('the profile page gives the expiry in minutes first, then the UTC time', () => {
  const page = (now) => confirmPage({
    id: 'x', action: 'unpublish', handle: 'alice.example.test', current: existing, currentCid: 'cid-1',
    expiresAt: Date.parse('2026-12-12T13:20:00Z'), now,
  });
  assert.match(page(Date.parse('2026-12-12T13:10:00Z')), /This link expires in 10 minutes, at 13:20 UTC\./);
  assert.match(page(Date.parse('2026-12-12T13:19:30Z')), /This link expires in 1 minute, at 13:20 UTC\./);
  assert.match(page(Date.parse('2026-12-12T13:20:00Z')), /This link expired at 13:20 UTC\./);
  assert.doesNotMatch(page(Date.parse('2026-12-12T13:10:00Z')), /2026-12-12T/);
});

test('profile results say the app isn’t told, and a removal page heads the record it removes', async () => {
  const { messagePage, confirmPage } = await import('../src/confirm/page.js');
  const cancelled = messagePage('Cancelled', 'Nothing was changed.', { notTold: 'Claude' });
  assert.match(cancelled, /<p class="next-step">Claude isn’t told about this\. Go back to the chat and tell it\.<\/p>/);
  assert.doesNotMatch(cancelled, /has been told/);
  assert.match(messagePage('Check your profile', 'Check it.', { notTold: '', profileDid: 'did:plc:abcdefghijklmnopqrstuvwx' }), /See your profile/);
  // No handle at hand: the DID form.
  assert.ok(messagePage('Check your profile', 'Check it.', { profileDid: 'did:plc:abcdefghijklmnopqrstuvwx' }).includes('href="https://app.itfti.org/profile/did%3Aplc%3Aabcdefghijklmnopqrstuvwx"'));
  const removal = confirmPage({ id: 'x'.repeat(43), action: 'unpublish', handle: 'alice.example.test', current: { summary: 'Fictional summary.' }, expiresAt: new Date(Date.now() + 600000).toISOString() });
  assert.match(removal, /<h2>Profile to remove<\/h2>/);
  assert.match(removal, /class="preview removal"/);
  assert.doesNotMatch(removal, /This is how it will read/);
});
