import { ToolError } from './tools.js';

const pendingId = { type: 'string', minLength: 43, maxLength: 43, description: 'The pendingId returned by a project or theory confirmation tool.' };
const expectedCid = { type: 'string', minLength: 1, maxLength: 200, description: 'The current record CID.' };
const key = { type: 'string', minLength: 1, maxLength: 512, description: 'The record key in the signed-in account.' };
const browserRule = 'Show the account and exact preview to the person. They must approve in their browser. This tool never writes to their account.';
const tool = (name, description, properties, required, handler, readOnlyHint = false) => ({
  name, description, inputSchema: { type: 'object', properties, required },
  annotations: { readOnlyHint }, requiresAuth: true, handler,
});

export function buildProjectTools({ projects, pending, publicBaseUrl, waitTimeoutMs = 50000 }) {
  const prepare = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { id, expiresAt } = pending.create({
      did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId },
    });
    return {
      account, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt,
      project: prepared.candidate.project,
      unclaimed: (prepared.candidate.project ?? prepared.candidate.current)?.unclaimed === true,
      diff: prepared.candidate.diff,
      theoryText: prepared.candidate.theory ? projects.theoryText(prepared.candidate.theory) : null,
      theory: prepared.candidate.theory,
      uncertainty: prepared.candidate.theory?.uncertainty ?? null,
      deletions: action === 'project_unpublish'
        ? [{ uri: prepared.candidate.projectUri, cid: prepared.expectedCid }, ...prepared.candidate.theories.map(({ uri, cid }) => ({ uri, cid }))]
        : action === 'theory_unpublish' ? prepared.candidate.theories.map(({ uri, cid }) => ({ uri, cid })) : [],
      notice: 'Support labels are judgements with reasons, not measurements. Other people’s readings are not changed.',
    };
  };
  const safe = (handler) => async (args, ctx) => {
    try { return await handler(args, ctx); }
    catch (error) { throw new ToolError(error instanceof Error ? error.message : 'The request could not be prepared.'); }
  };
  return [
    tool('project_list', 'List projects held in your account and their theory versions, including inferred theories for unclaimed projects. Returns keys and current CIDs.', {}, [],
      safe((args, ctx) => projects.list(ctx.did)), true),
    tool('project_publish', `Prepare a project draft and return its preview, pendingId and confirmUrl. ${browserRule}`, {
      draft: { type: 'object', description: 'An itf.project-draft/0.1-local object with project fields, a theoryOfChange, or both. An inferred theory requires an unclaimed project held in this account. An optional projectUri must belong to this account.' },
    }, ['draft'], safe(async ({ draft }, ctx) => prepare(ctx, 'project_publish', await projects.preparePublish(ctx.did, draft)))),
    tool('project_unpublish', `Prepare removal of a project held in your account and optionally its theory versions. ${browserRule}`, {
      key, expectedCid, includeTheories: { type: 'boolean', description: 'Also remove the listed theory versions in this account, including inferred versions for an unclaimed project. Other people’s readings stay untouched.' },
    }, ['key', 'expectedCid', 'includeTheories'], safe(async ({ key, expectedCid, includeTheories }, ctx) =>
      prepare(ctx, 'project_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, includeTheories)))),
    tool('theory_unpublish', `Prepare removal of a theory for a project in your account. Inferred theories can be removed for unclaimed projects. Other people’s readings stay untouched. ${browserRule}`, {
      key, expectedCid,
    }, ['key', 'expectedCid'], safe(async ({ key, expectedCid }, ctx) =>
      prepare(ctx, 'theory_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, false, true)))),
    tool('project_publish_wait', 'Wait up to 50 seconds for the browser decision on your pending project or theory action. Call again after still_waiting, no faster than one call per response. On changes_requested, show the note as the person’s feedback, revise the draft and call project_publish again. Stop on approved, partial, cancelled or expired. Approval happens only in the browser.', {
      pendingId,
    }, ['pendingId'], safe(({ pendingId }, ctx) => pending.wait(pendingId, {
      did: ctx.did, clientId: ctx.clientId, timeoutMs: waitTimeoutMs, signal: ctx.signal,
    })), true),
  ];
}
