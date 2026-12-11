import { ToolError, textApprovalId } from './tools.js';
import { createPending } from '../confirm/pending.js';
import { hasFundingScope, hasProjectScope } from '../rules/api.js';
import { FUNDING_ACTIONS, fundingText } from '../funding.js';

const pendingId = { type: 'string', minLength: 43, maxLength: 43, description: 'The pendingId returned by a project or theory confirmation tool.' };
const expectedCid = { type: 'string', minLength: 1, maxLength: 200, description: 'The current record CID.' };
const key = { type: 'string', minLength: 1, maxLength: 512, description: 'The record key in the signed-in account.' };
const approvalRule = 'This tool never writes. Show the account and exact preview. If it returns approvalId, get explicit approval in chat before calling project_confirm. If it returns confirmUrl, the person must approve in their browser.';
const tool = (name, description, properties, required, handler, readOnlyHint = false) => ({
  name, description, inputSchema: { type: 'object', properties, required },
  annotations: { readOnlyHint }, requiresAuth: true, handler,
});

export function buildProjectTools({ auth, projects, funding, pending, publicBaseUrl, waitTimeoutMs = 50000 }) {
  const reviewed = createPending();
  const canPublishText = (ctx) => auth.canPublishText?.(ctx);
  const prepare = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const theories = prepared.candidate.theories.map(({ uri, cid, record }) => ({ uri, cid, title: record.title }));
    const preview = {
      account,
      project: prepared.candidate.project,
      unclaimed: (prepared.candidate.project ?? prepared.candidate.current)?.unclaimed === true,
      diff: prepared.candidate.diff,
      theoryText: prepared.candidate.theory ? projects.theoryText(prepared.candidate.theory) : null,
      theory: prepared.candidate.theory,
      uncertainty: prepared.candidate.theory?.uncertainty ?? null,
      deletions: action === 'project_unpublish'
        ? [{ uri: prepared.candidate.projectUri, cid: prepared.expectedCid, title: prepared.candidate.project.name }, ...theories]
        : action === 'theory_unpublish' ? theories : [],
      notice: 'Support labels are judgements with reasons, not measurements. Other people’s readings are not changed.',
      ...(prepared.candidate.fundingEntries?.length > 0 && {
        funding: prepared.candidate.fundingEntries.map((entry) => fundingText(entry, {
          unclaimed: (prepared.candidate.project ?? prepared.candidate.current)?.unclaimed === true,
          holder: account.displayName || account.handle, projectName: (prepared.candidate.project ?? prepared.candidate.current)?.name,
        })),
        fundingNotice: 'Each funding entry is published as its own public record after the project.',
      }),
    };
    // A new theory has a diagram to review. Removals list the exact record versions.
    if (!prepared.candidate.theory && canPublishText(ctx)) {
      if (action === 'project_publish' && !preview.diff.length && !prepared.candidate.fundingEntries?.length) return { ...preview, unchanged: true };
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({
      did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId },
    });
    return {
      ...preview, deletions: preview.deletions.map(({ uri, cid }) => ({ uri, cid })),
      pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt,
    };
  };
  // A funding entry is text only, so it can be approved in chat with the
  // publishing grant, or in the browser.
  const prepareFunding = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const project = candidate.project;
    const shown = candidate.funding ?? candidate.current;
    const preview = {
      account,
      project: { uri: candidate.projectUri, name: project?.name ?? null, unclaimed: project?.unclaimed === true },
      entry: candidate.funding,
      before: candidate.current,
      diff: candidate.diff,
      publicText: fundingText(shown, {
        unclaimed: project?.unclaimed === true, holder: account.displayName || account.handle, projectName: project?.name,
      }),
      deletions: action === 'funding_unpublish'
        ? [{ uri: `at://${ctx.did}/org.itfti.funding/${candidate.fundingKey}`, cid: prepared.expectedCid, title: candidate.current.funder.name }] : [],
      notice: 'This is a public statement by the account that holds the project. The funder didn’t confirm it.',
    };
    if (canPublishText(ctx)) {
      if (action === 'funding_publish' && !preview.diff.length) return { ...preview, unchanged: true };
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId } });
    return { ...preview, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt };
  };
  const fundingEntry = {
    type: 'object',
    description: 'One funding entry, as in the org.itfti.funding record: funder {name, website (https), orgId?}, outcome (awarded, pending, rejected or withdrawn), and optional programme, year, kind (grant, in-kind, prize, contract), amount {value, currency}, evidence (https). An unclaimed project needs evidence.',
  };
  const safe = (handler) => async (args, ctx) => {
    try { return await handler(args, ctx); }
    catch (error) { throw new ToolError(error instanceof Error ? error.message : 'The request could not be prepared.'); }
  };
  return [
    tool('project_list', 'List projects held in your account and their theory versions, including inferred theories for unclaimed projects. Returns keys and current CIDs.', {}, [],
      safe((args, ctx) => projects.list(ctx.did)), true),
    tool('project_publish', `Prepare a project draft. Drafts with a theory diagram use browser approval. ${approvalRule}`, {
      draft: { type: 'object', description: 'An itf.project-draft/0.1-local object with project fields, a theoryOfChange, or both. An inferred theory requires an unclaimed project held in this account. An optional projectUri must belong to this account.' },
    }, ['draft'], safe(async ({ draft }, ctx) => prepare(ctx, 'project_publish', await projects.preparePublish(ctx.did, draft)))),
    tool('project_unpublish', `Prepare removal of a project held in your account and optionally its theory versions. ${approvalRule}`, {
      key, expectedCid, includeTheories: { type: 'boolean', description: 'Also remove the listed theory versions in this account, including inferred versions for an unclaimed project. Other people’s readings stay untouched.' },
    }, ['key', 'expectedCid', 'includeTheories'], safe(async ({ key, expectedCid, includeTheories }, ctx) =>
      prepare(ctx, 'project_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, includeTheories)))),
    tool('theory_unpublish', `Prepare removal of a theory for a project in your account. Inferred theories can be removed for unclaimed projects. Other people’s readings stay untouched. ${approvalRule}`, {
      key, expectedCid,
    }, ['key', 'expectedCid'], safe(async ({ key, expectedCid }, ctx) =>
      prepare(ctx, 'theory_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, false, true)))),
    tool('funding_list', 'List funding entries held in your account, optionally for one project. Returns keys, current CIDs and records.', {
      projectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'Optional at:// URI of a project in your account.' },
    }, [], safe(({ projectUri }, ctx) => funding.list(ctx.did, projectUri)), true),
    tool('funding_publish', `Prepare a funding entry for a project in your account: what funding it received or applied for. Pass key and expectedCid to edit an entry. The entry is a public statement by the project, not confirmed by the funder. ${approvalRule}`, {
      projectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'The at:// URI of the project in your account.' },
      entry: fundingEntry,
      key: { ...key, description: 'To edit: the funding entry’s record key.' },
      expectedCid: { ...expectedCid, description: 'To edit: the entry’s current CID from funding_list.' },
    }, ['projectUri', 'entry'], safe(async (args, ctx) => prepareFunding(ctx, 'funding_publish', await funding.preparePublish(ctx.did, args)))),
    tool('funding_unpublish', `Prepare removal of a funding entry held in your account. ${approvalRule}`, {
      key, expectedCid,
    }, ['key', 'expectedCid'], safe(async ({ key: entryKey, expectedCid: cid }, ctx) =>
      prepareFunding(ctx, 'funding_unpublish', await funding.prepareRemoval(ctx.did, entryKey, cid)))),
    tool('project_confirm', 'Apply the exact reviewed text-only project or funding publication, edit or removal. Call only after the person has seen the signed-in account and exact preview and explicitly approved the change in chat.', {
      approvalId: textApprovalId,
    }, ['approvalId'], safe(async ({ approvalId }, ctx) => {
      const canWrite = () => canPublishText(ctx);
      if (!canWrite()) throw new Error('This connection cannot publish text changes. Allow text publishing when signing in and prepare the change again.');
      const draft = reviewed.peek(approvalId);
      if (!draft || draft.did !== ctx.did || draft.binding.clientId !== ctx.clientId || draft.binding.grant !== ctx.profileUpdateGrant) {
        throw new Error('The reviewed change is unavailable for this connection. Prepare it and ask the person to approve it again.');
      }
      reviewed.take(approvalId);
      const session = await Promise.resolve().then(() => auth.restoreSession(ctx.did)).catch(() => null);
      const { action, candidate, expectedCid } = draft.candidate;
      const needsFunding = FUNDING_ACTIONS.has(action) || candidate.fundingEntries?.length > 0;
      if (session?.sub !== ctx.did || !await hasProjectScope(session) || (needsFunding && !await hasFundingScope(session))) {
        throw new Error(needsFunding
          ? 'Sign in again with project and funding permissions, then prepare and review the change.'
          : 'Sign in again with project permissions, then prepare and review the change.');
      }
      if (!canWrite() || candidate.theory) throw new Error('This text approval is no longer available.');
      if (action === 'funding_publish') return funding.publish(session, action, candidate, expectedCid, { canWrite });
      if (action === 'funding_unpublish') return funding.remove(session, action, candidate, expectedCid, { canWrite });
      return action === 'project_publish'
        ? projects.publish(session, action, candidate, expectedCid, { canWrite })
        : projects.remove(session, action, candidate, expectedCid, { canWrite });
    })),
    tool('project_publish_wait', 'Wait up to 50 seconds for the browser decision on a project or theory action with a confirmUrl. Call again after still_waiting, no faster than one call per response. On changes_requested, show the note as the person’s feedback, revise the draft and call project_publish again. Stop on approved, partial, cancelled or expired.', {
      pendingId,
    }, ['pendingId'], safe(({ pendingId }, ctx) => pending.wait(pendingId, {
      did: ctx.did, clientId: ctx.clientId, timeoutMs: waitTimeoutMs, signal: ctx.signal,
    })), true),
  ];
}
