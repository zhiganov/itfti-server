import { ScopeRequiredError, ToolError, textApprovalId } from './tools.js';
import { TOOL_SCOPES } from '../auth/scope.js';
import { createPending } from '../confirm/pending.js';
import { hasContributionScope, hasFundingScope, hasGuildScope, hasGuildTheoryScope, hasProjectScope } from '../rules/api.js';
import { GUILD_THEORY_ACTIONS } from '../projects.js';
import { FUNDING_ACTIONS, fundingText } from '../funding.js';
import { HANDOVER_ACTIONS } from '../handover.js';
import { CONTRIBUTORS_NOTICE, MAX_CONTRIBUTORS, MAX_READINGS, PROJECT_FIELD_ACTIONS, readingsNotice } from '../project-fields.js';
import { accountName } from '../accountNames.js';
import { CONTRIBUTION_ACTIONS, KINDS, STATUSES, partText } from '../contributions.js';
import { GUILD_ACTIONS, GUILD_REMOVALS, supportText } from '../guilds.js';
import { liveProjectName } from '../rules/project-ref.js';
import { guildName } from '../rules/guilds.js';
import { guildUrl } from '../pageUrls.js';
import { ENDED_LINE, SUPPORTS_HINT, SUPPORTS_STAY } from '../confirm/guild-page.js';

const pendingId = { type: 'string', minLength: 43, maxLength: 43, description: 'The pendingId returned by a project or theory confirmation tool.' };
const expectedCid = { type: 'string', minLength: 1, maxLength: 200, description: 'The current record CID.' };
const key = { type: 'string', minLength: 1, maxLength: 512, description: 'The record key in the signed-in account.' };
const approvalRule = 'This tool never writes. Show the account and exact preview. If it returns approvalId, get explicit approval in chat before calling project_confirm. If it returns confirmUrl, the person must approve in their browser.';
// What each tool writes, or prepares to write. Lists and waiting only read.
const TOOL_WRITES = {
  project_publish: TOOL_SCOPES.projectFundingAndGuild,
  project_unpublish: TOOL_SCOPES.project,
  theory_unpublish: TOOL_SCOPES.projectAndGuild,
  funding_publish: TOOL_SCOPES.projectAndFunding,
  funding_unpublish: TOOL_SCOPES.projectAndFunding,
  contribution_publish: TOOL_SCOPES.contribution,
  contribution_unpublish: TOOL_SCOPES.contribution,
  project_offer: TOOL_SCOPES.project,
  project_move: TOOL_SCOPES.projectAndFunding,
  project_contributors: TOOL_SCOPES.project,
  project_readings: TOOL_SCOPES.project,
  project_confirm: TOOL_SCOPES.confirm,
  guild_publish: TOOL_SCOPES.guild,
  guild_unpublish: TOOL_SCOPES.guild,
  support_publish: TOOL_SCOPES.guild,
  support_end: TOOL_SCOPES.guild,
  support_unpublish: TOOL_SCOPES.guild,
};
// Each tool's title and hints for clients: [title, readOnlyHint, destructiveHint].
// Removals, a move that can't be undone, and project_confirm (which applies
// removals too) are destructive.
const TOOL_HINTS = {
  project_list: ['List your projects', true, false],
  project_publish: ['Publish a project', false, false],
  project_unpublish: ['Remove a project', false, true],
  theory_unpublish: ['Remove a theory of change', false, true],
  funding_list: ['List funding', true, false],
  funding_publish: ['Publish funding', false, false],
  funding_unpublish: ['Remove funding', false, true],
  contribution_list: ['List your parts', true, false],
  notifications_list: ['Your notifications', true, false],
  contribution_publish: ['Publish your part', false, false],
  contribution_unpublish: ['Remove your part', false, true],
  project_offer: ['Offer a project page', false, false],
  project_move: ['Mark a project page moved', false, true],
  project_contributors: ['Change a project\'s contributors', false, false],
  project_readings: ['Choose reconstructions to show', false, false],
  project_confirm: ['Confirm a change', false, true],
  project_publish_wait: ['Wait for browser approval', true, false],
  guild_get: ['Read a guild', true, false],
  guild_publish: ['Publish a guild', false, false],
  guild_unpublish: ['Remove a guild', false, true],
  support_publish: ['Publish a support', false, false],
  support_end: ['End a support', false, false],
  support_unpublish: ['Remove a support', false, true],
};
const tool = (name, description, properties, required, handler) => {
  const [title, readOnlyHint, destructiveHint] = TOOL_HINTS[name];
  return {
    name, description, inputSchema: { type: 'object', properties, required },
    annotations: { title, readOnlyHint, destructiveHint }, scopes: TOOL_WRITES[name] ?? TOOL_SCOPES.read, handler,
  };
};

export function buildProjectTools({ auth, projects, funding, handover, projectFields, contributions, guilds, notifications, pending, publicBaseUrl, waitTimeoutMs = 50000 }) {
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
      // The page's public attribution, as the browser preview and the app say it.
      ...((prepared.candidate.project ?? prepared.candidate.current)?.unclaimed === true && {
        attribution: `${accountName(account)} made this page. ${(prepared.candidate.project ?? prepared.candidate.current).name} hasn't claimed it.`,
      }),
      diff: prepared.candidate.diff,
      theoryText: prepared.candidate.theory ? projects.theoryText(prepared.candidate.theory) : null,
      theory: prepared.candidate.theory,
      // Which question the theory answers: impact (the default) or flywheel.
      ...(prepared.candidate.theory && { theoryKind: prepared.candidate.theory.focus === 'flywheel' ? 'flywheel' : 'impact' }),
      uncertainty: prepared.candidate.theory?.uncertainty ?? null,
      deletions: action === 'project_unpublish'
        ? [{ uri: prepared.candidate.projectUri, cid: prepared.expectedCid, title: prepared.candidate.project.name }, ...theories]
        : action === 'theory_unpublish' ? theories : [],
      notice: 'Support labels are judgements with reasons, not measurements. Other people’s readings are not changed.',
      ...(prepared.candidate.offered && {
        startsFrom: { uri: prepared.candidate.offered.uri, name: prepared.candidate.offered.name, holder: prepared.candidate.offered.holder },
        handoverNotice: `This page starts from ${prepared.candidate.offered.name}. After it is published, its holder marks that page moved. We don’t notify them, so tell them your page is ready.`,
      }),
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
  // Offering a page and marking it moved change one project record, so they can
  // be approved in chat with the publishing grant, or in the browser.
  const prepareHandover = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const preview = {
      account, project: { uri: candidate.projectUri, name: candidate.current.name },
      ...(action === 'project_offer' ? {
        offeredTo: candidate.offeredTo, withdrawnFrom: candidate.withdrawnFrom, startUrl: candidate.startUrl,
        notice: candidate.offeredTo
          ? 'Anyone can see who a page is offered to. We don’t notify them: after approval, send them the start link. They start their own page from it, then you mark this page moved with project_move.'
          : candidate.startedPage
            ? `${candidate.withdrawnFrom.displayName || candidate.withdrawnFrom.handle} has already published a page from this one (${candidate.startedPage.name}). If you withdraw, their page stays, but this page won’t link to it.`
            : 'Withdrawing removes the offer. Nothing else changes.',
        ...(candidate.startedPage && { startedPage: candidate.startedPage }),
      } : {
        newPage: candidate.newPage, newOwner: candidate.newOwner,
        removes: [...candidate.leftBehind.theories, ...candidate.leftBehind.funding].map(({ uri, title }) => ({ uri, title })),
        notice: `You can’t undo this. ${candidate.current.name} will only link to the new page, and you can’t edit it again. Its theory and funding stop showing anywhere.${candidate.removeLeftBehind ? ' The listed records are removed from your account. Reconstructions the new page keeps are never removed.' : ' They stay in your account unless you pass removeLeftBehind.'}`,
      }),
    };
    // Moving a page can't be undone, so it is always approved in the browser
    // (Artem, 2026-12-12), whatever the connection's grant.
    if (canPublishText(ctx) && action !== 'project_move') {
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId } });
    return { ...preview, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt };
  };
  // The people a page names and the reconstructions it shows change one
  // project record, so they can be approved in chat with the publishing grant,
  // or in the browser.
  const prepareFields = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const project = { uri: candidate.projectUri, name: candidate.current.name };
    const preview = action === 'project_contributors'
      ? { account, project, ...candidate.contributors, notice: CONTRIBUTORS_NOTICE }
      : {
        account, project, shown: candidate.readings.shown, noLongerShown: candidate.readings.noLongerShown,
        after: candidate.readings.after, notice: readingsNotice(candidate.current.name),
      };
    if (prepared.unchanged) return { ...preview, unchanged: true };
    if (canPublishText(ctx)) {
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, candidate, expectedCid: prepared.expectedCid, binding: { clientId: ctx.clientId } });
    return { ...preview, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt };
  };
  // A part is text only, so it can be approved in chat with the publishing
  // grant, or in the browser. The preview uses the app's words for it.
  const prepareContribution = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const shown = candidate.contribution ?? candidate.current;
    const preview = {
      account,
      project: { uri: candidate.projectUri, name: candidate.project.name, namesYou: candidate.named },
      part: candidate.contribution,
      before: candidate.current,
      diff: candidate.diff,
      publicText: partText(shown, { named: candidate.named, projectName: candidate.project.name }),
      deletions: action === 'contribution_unpublish'
        ? [{ uri: `at://${ctx.did}/org.itfti.contribution/${candidate.contributionKey}`, cid: prepared.expectedCid, title: candidate.current.role }] : [],
    };
    preview.notice = preview.publicText.shownWhere;
    if (canPublishText(ctx)) {
      if (action === 'contribution_publish' && !preview.diff.length) return { ...preview, unchanged: true };
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId } });
    return { ...preview, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt };
  };
  // A guild record and its supports are text only, so they can be approved in
  // chat with the publishing grant, like the other text changes, removals
  // included (as project removals are), or in the browser. The preview uses
  // the app's words.
  const prepareGuild = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const removal = GUILD_REMOVALS.has(action);
    let preview;
    if (candidate.kind === 'guild') {
      preview = {
        account, url: guildUrl(ctx.did, account.handle),
        guild: candidate.group, before: candidate.current, diff: candidate.diff,
        deletions: removal ? [{ uri: `at://${ctx.did}/org.itfti.group/self`, cid: prepared.expectedCid, title: guildName(candidate.current) || account.handle }] : [],
        ...(removal && { notice: SUPPORTS_STAY }),
      };
    } else {
      const shown = candidate.support ?? candidate.current;
      // The live page's name, not the copy saved in the support (itfti-website#162).
      const name = liveProjectName(shown.project, candidate.page?.record);
      preview = {
        account, url: guildUrl(ctx.did, account.handle),
        project: { uri: candidate.projectUri, name },
        support: candidate.support, before: candidate.current, diff: candidate.diff,
        publicText: supportText(shown, Date.now(), name),
        deletions: removal ? [{ uri: `at://${ctx.did}/org.itfti.supports/${candidate.supportKey}`, cid: prepared.expectedCid, title: name }] : [],
        notice: action === 'support_end' ? `${ENDED_LINE} ${SUPPORTS_HINT}` : SUPPORTS_HINT,
      };
    }
    if (canPublishText(ctx)) {
      if (!removal && !preview.diff.length) return { ...preview, unchanged: true };
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId } });
    return { ...preview, pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt };
  };
  // A guild's own theory of change (itfti-website#178). Publishing it has a
  // diagram, so it is always approved in the browser; a removal can be
  // approved in chat with the publishing grant, as a project theory's can.
  const prepareGuildTheory = async (ctx, action, prepared) => {
    if (!ctx.clientId) throw new Error('Sign in through this connection again.');
    const account = await projects.account(ctx.did);
    const { candidate } = prepared;
    const preview = {
      account, url: guildUrl(ctx.did, account.handle),
      guild: { uri: candidate.guildUri, name: candidate.guildName, ...(action === 'guild_theory_publish' && { cid: prepared.expectedCid }) },
      theoryText: candidate.theory ? projects.theoryText(candidate.theory) : null,
      theory: candidate.theory,
      ...(candidate.theory && { theoryKind: candidate.theory.focus === 'flywheel' ? 'flywheel' : 'impact' }),
      uncertainty: candidate.theory?.uncertainty ?? null,
      deletions: candidate.theories.map(({ uri, cid, record }) => ({ uri, cid, title: record.title })),
      notice: 'Support labels are judgements with reasons, not measurements.',
    };
    if (action === 'guild_theory_unpublish' && canPublishText(ctx)) {
      const { id, expiresAt } = reviewed.create({
        did: ctx.did, action: 'reviewed-project', candidate: structuredClone({ action, ...prepared }),
        binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
      });
      return { ...preview, approvalId: id, expiresAt };
    }
    const { id, expiresAt } = pending.create({ did: ctx.did, action, ...prepared, binding: { clientId: ctx.clientId } });
    return {
      ...preview, deletions: preview.deletions.map(({ uri, cid }) => ({ uri, cid })),
      pendingId: id, confirmUrl: `${publicBaseUrl}/confirm/${id}`, expiresAt,
    };
  };
  // project_publish and theory_unpublish take a guild's theory too.
  const preparePage = (ctx, action, prepared) => prepared.candidate.kind === 'guild-theory'
    ? prepareGuildTheory(ctx, action === 'project_publish' ? 'guild_theory_publish' : 'guild_theory_unpublish', prepared)
    : prepare(ctx, action, prepared);
  const part = {
    type: 'object',
    description: `Your part, as in the org.itfti.contribution record: role (what you did, one line up to 120 characters, such as "one editing pass on the meeting guide"), kind (${KINDS.join(', ')}), status (${Object.entries(STATUSES).map(([value, label]) => `${value}: ${label}`).join('; ')}), and optional summary (more detail, up to 500 characters), periodStart and periodEnd (months such as 2025-03). Describe the work, not its impact. A change replaces these fields and keeps the rest of the record.`,
  };
  const fundingEntry = {
    type: 'object',
    description: 'One funding entry, as in the org.itfti.funding record: funder {name, website (https), orgId?}, outcome (awarded, pending, rejected or withdrawn), and optional programme, year, kind (grant, in-kind, prize, contract, equity, recoverable-grant, donation, incubation), amount {value, currency}, evidence (an https link, or the at:// address of a public record by DID). An unclaimed project needs evidence.',
  };
  const safe = (handler) => async (args, ctx) => {
    try { return await handler(args, ctx); }
    catch (error) {
      if (error instanceof ToolError) throw error;
      // A write the account server refused for a missing permission (rules/api.js).
      if (error?.code === 'ProjectPermissionRequired') throw new ScopeRequiredError(error.message);
      throw new ToolError(error instanceof Error ? error.message : 'The request could not be prepared.');
    }
  };
  const guildFields = {
    type: 'object',
    description: 'Fields of the org.itfti.group record: name (up to 120 characters), summary (up to 300), areas (areas of impact, up to 8 strings), links ([{label, url}] with https links, up to 8), supportProfile (an https link to its public itf-manifest.json), reports (up to 10, as on a project). An edit changes only the fields given; the rest stay, and an empty value ("" or []) clears an optional field.',
  };
  const supportFields = {
    type: 'object',
    description: 'The support, as in the org.itfti.supports record: project (the project page it supports, by its at:// URI or its app.itfti.org link, handle or DID form; stored by DID with the page’s name), covers (what the support covers, up to 300 characters, such as "maintenance help and peer review"), since and until (months such as 2026-03; leave until out while it continues). An edit changes only the fields given, and "" clears one.',
  };
  const supportKey = { ...key, description: 'The support’s record key, from guild_get.' };
  const supportCid = { ...expectedCid, description: 'The support’s current CID, from guild_get.' };
  const guildTools = guilds ? [
    tool('guild_get', 'Read a guild: its org.itfti.group record and the projects it says it supports (its org.itfti.supports records), as its guild page shows them. Reads the signed-in account’s guild, or any account’s by handle or DID. Returns keys and current CIDs. Supports are one-sided: the guild says it supports a project; the project hasn’t confirmed it. Also returns the guild’s own theories as its page shows them: theoryOfChange and flywheel (the newest of each, with key, uri, cid, title, focus, createdAt and the record), and earlierVersions and earlierFlywheels (the same without the record), newest first. Publish one with project_publish (a draft with guildUri) and remove a version with theory_unpublish.', {
      actor: { type: 'string', minLength: 1, maxLength: 253, description: 'Optional handle (with or without @) or DID. Leave out for your own guild.' },
    }, [], safe(async ({ actor }, ctx) => {
      const did = actor === undefined ? ctx.did : await guilds.resolve(actor);
      const [account, found] = await Promise.all([projects.account(did), guilds.read(did)]);
      // Theories count only while the guild record exists, as on its page.
      const theories = found.guild ? await projects.guildTheories(did, found.guild.record) : {
        theoryOfChange: null, earlierVersions: [], flywheel: null, earlierFlywheels: [],
      };
      return { account, url: guildUrl(did, account.handle), ...found, ...theories };
    })),
    tool('guild_publish', `Prepare your guild page: create or edit the org.itfti.group record in your account. ${approvalRule}`, {
      guild: guildFields,
    }, ['guild'], safe(async (args, ctx) => prepareGuild(ctx, 'guild_publish', await guilds.preparePublish(ctx.did, args)))),
    tool('guild_unpublish', `Prepare removal of your guild page (the org.itfti.group record). Its supports stay until you remove them with support_unpublish. ${approvalRule}`, {
      expectedCid: { ...expectedCid, description: 'The guild record’s current CID, from guild_get.' },
    }, ['expectedCid'], safe(async ({ expectedCid: cid }, ctx) => prepareGuild(ctx, 'guild_unpublish', await guilds.prepareRemoval(ctx.did, cid)))),
    tool('support_publish', `Prepare a statement that your guild supports a project page: an org.itfti.supports record in your account. It is one-sided: the guild says it supports the project, and the project hasn’t confirmed it. Pass key and expectedCid to edit a support. ${approvalRule}`, {
      support: supportFields, key: { ...supportKey, description: 'To edit: the support’s record key, from guild_get.' }, expectedCid: { ...supportCid, description: 'To edit: the support’s current CID, from guild_get.' },
    }, ['support'], safe(async (args, ctx) => prepareGuild(ctx, 'support_publish', await guilds.prepareSupport(ctx.did, args)))),
    tool('support_end', `Prepare to end a support: its status becomes ended, until the first day of this month unless it ended earlier. The guild page shows it as ended. ${approvalRule}`, {
      key: supportKey, expectedCid: supportCid,
    }, ['key', 'expectedCid'], safe(async ({ key: entryKey, expectedCid: cid }, ctx) => prepareGuild(ctx, 'support_end', await guilds.prepareEnd(ctx.did, entryKey, cid)))),
    tool('support_unpublish', `Prepare removal of a support from your account. ${approvalRule}`, {
      key: supportKey, expectedCid: supportCid,
    }, ['key', 'expectedCid'], safe(async ({ key: entryKey, expectedCid: cid }, ctx) => prepareGuild(ctx, 'support_unpublish', await guilds.prepareSupportRemoval(ctx.did, entryKey, cid)))),
  ] : [];
  return [
    tool('project_list', 'List projects held in your account and every theory version that belongs to each, with shown: false for one its page doesn’t show (a reconstruction on a page the account runs). Returns keys and current CIDs. Your guild’s theories are listed by guild_get, not here.', {}, [],
      safe((args, ctx) => projects.list(ctx.did))),
    tool('project_publish', `Prepare a project draft. Drafts with a theory diagram use browser approval. ${approvalRule}`, {
      draft: { type: 'object', description: 'An itf.project-draft/0.1-local object with project fields, a theoryOfChange, or both. An inferred theory requires an unclaimed project held in this account. A theoryOfChange may set focus: "flywheel" for how the project keeps itself going and its effort compounds (steps whose links loop back); without it, it is a theory of change about impact. An optional projectUri must belong to this account; an edit changes only the project fields the draft names, the rest stay, and an empty value ("" or []) clears an optional field. To start a page from one offered to this account, set project.movedFrom to its at:// URI and leave out projectUri: its contributors and readings are copied unless the draft lists readings. For your guild’s own theory of change or flywheel, use a draft with only format, guildUri and theoryOfChange: guildUri is your guild record, at://<your DID>/org.itfti.group/self (guild_get shows it), and the theory must be stated (a guild page shows no reconstructions). It always needs browser approval, and it fails if the guild record changes before then.' },
    }, ['draft'], safe(async ({ draft }, ctx) => preparePage(ctx, 'project_publish', await projects.preparePublish(ctx.did, draft)))),
    tool('project_unpublish', `Prepare removal of a project held in your account and optionally its theory versions. ${approvalRule}`, {
      key, expectedCid, includeTheories: { type: 'boolean', description: 'Also remove the listed theory versions in this account, including inferred versions for an unclaimed project. Other people’s readings stay untouched.' },
    }, ['key', 'expectedCid', 'includeTheories'], safe(async ({ key, expectedCid, includeTheories }, ctx) =>
      prepare(ctx, 'project_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, includeTheories)))),
    tool('theory_unpublish', `Prepare removal of a theory version for a project in your account, shown on its page or not, or of a version of your guild’s theory of change or flywheel (keys from guild_get). A theory record in your account that names another account’s guild can be removed too. Other people’s readings stay untouched. ${approvalRule}`, {
      key, expectedCid,
    }, ['key', 'expectedCid'], safe(async ({ key, expectedCid }, ctx) =>
      preparePage(ctx, 'theory_unpublish', await projects.prepareRemoval(ctx.did, key, expectedCid, false, true)))),
    tool('funding_list', 'List funding entries held in your account, optionally for one project. Returns keys, current CIDs and records.', {
      projectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'Optional at:// URI of a project in your account.' },
    }, [], safe(({ projectUri }, ctx) => funding.list(ctx.did, projectUri))),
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
    tool('contribution_list', 'List the parts you published in projects (your org.itfti.contribution records), optionally for one project page. Returns keys, current CIDs and records.', {
      projectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'Optional at:// URI of a project page.' },
    }, [], safe(({ projectUri }, ctx) => contributions.list(ctx.did, projectUri))),
    ...(notifications ? [tool('notifications_list', 'List what involves your account, as the ItFtI app’s Notifications page shows it: offers and handovers waiting for you or someone else, people who say they worked on your projects, projects that list your reconstruction, and projects that name you. Each event has its sentence, links, date and, where there is one, the app page that takes the step. Read-only. Rows someone dismissed in the app and which events they have seen are kept on their device only, so they are not reflected here. The list comes from the public index and can take a few minutes to show a change.', {}, [],
      safe((args, ctx) => notifications.list(ctx.did)))] : []),
    tool('contribution_publish', `Prepare your part in a project: what you did, saved as a public record in your own account and pointing at the project page. It shows as confirmed only when the project names you as a contributor; otherwise it shows under Other contributions on your profile. One part per project: pass key and expectedCid to change it. ${approvalRule}`, {
      projectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'The at:// URI of the project page, in any account.' },
      part,
      key: { ...key, description: 'To change your part: its record key.' },
      expectedCid: { ...expectedCid, description: 'To change your part: its current CID from contribution_list.' },
    }, ['projectUri', 'part'], safe(async (args, ctx) => prepareContribution(ctx, 'contribution_publish', await contributions.preparePublish(ctx.did, args)))),
    tool('contribution_unpublish', `Prepare removal of your part in a project. ${approvalRule}`, {
      key, expectedCid,
    }, ['key', 'expectedCid'], safe(async ({ key: partKey, expectedCid: cid }, ctx) =>
      prepareContribution(ctx, 'contribution_unpublish', await contributions.prepareRemoval(ctx.did, partKey, cid)))),
    tool('project_offer', `Prepare to offer a project page in your account to another account, such as the project’s own, or withdraw the offer with account null. The other account then starts its own page from it with project_publish (a draft whose project has movedFrom), and you mark this page moved with project_move. Nobody is notified: give the person the startUrl. ${approvalRule}`, {
      key, expectedCid,
      account: { type: ['string', 'null'], maxLength: 300, description: 'The Bluesky handle or DID to offer the page to, or null to withdraw the offer.' },
    }, ['key', 'expectedCid', 'account'], safe(async (args, ctx) => prepareHandover(ctx, 'project_offer', await handover.prepareOffer(ctx.did, args)))),
    tool('project_move', `Prepare to mark a project page in your account moved to the page the offered account started from it. This can’t be undone: the old page only links to the new one. Optionally remove the old page’s theory versions and funding entries left in your account. This tool never writes. Show the account and exact preview, then give the person the confirmUrl: a move can't be undone, so the person must approve in their browser, never in chat.`, {
      key, expectedCid,
      newProjectUri: { type: 'string', minLength: 1, maxLength: 600, description: 'The at:// URI of the new page, in the account the page was offered to. Its movedFrom must be this page.' },
      removeLeftBehind: { type: 'boolean', description: 'Also remove this page’s theory versions and funding entries from your account. Reconstructions the new page keeps are never removed. Default false.' },
    }, ['key', 'expectedCid', 'newProjectUri'], safe(async (args, ctx) => prepareHandover(ctx, 'project_move', await handover.prepareMove(ctx.did, args)))),
    ...(projectFields ? [
      tool('project_contributors', `Prepare a change to the people a project page in your account names as contributors (the contributors field of its org.itfti.project record). Name only people who agreed. Each is stored by DID; the preview shows names and handles. Only this field changes; project_publish drafts can't carry it. Nobody is notified. ${approvalRule}`, {
        key, expectedCid,
        add: { type: 'array', maxItems: MAX_CONTRIBUTORS, items: { type: 'string', minLength: 1, maxLength: 300 }, description: `Bluesky handles or DIDs to name. Up to ${MAX_CONTRIBUTORS} people in all, add and remove together.` },
        remove: { type: 'array', maxItems: MAX_CONTRIBUTORS, items: { type: 'string', minLength: 1, maxLength: 300 }, description: 'Bluesky handles or DIDs the page names now, to stop naming.' },
      }, ['key', 'expectedCid'], safe(async (args, ctx) => prepareFields(ctx, 'project_contributors', await projectFields.prepareContributors(ctx.did, args)))),
      tool('project_readings', `Prepare which reconstructions by other accounts a project page in your account shows (the readings field of its org.itfti.project record). A reconstruction is an inferred org.itfti.theoryOfChange record by another account whose project is this page, or the page it started from. It is listed at its current version. Your own theory versions already belong to the page. Only this field changes; up to ${MAX_READINGS} are listed. Nobody is notified. ${approvalRule}`, {
        key, expectedCid,
        show: { type: 'array', maxItems: MAX_READINGS, items: { type: 'string', minLength: 1, maxLength: 300 }, description: 'at:// URIs of org.itfti.theoryOfChange records to show, with a handle or DID.' },
        hide: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 300 }, description: 'at:// URIs of listed reconstructions to stop showing.' },
      }, ['key', 'expectedCid'], safe(async (args, ctx) => prepareFields(ctx, 'project_readings', await projectFields.prepareReadings(ctx.did, args)))),
    ] : []),
    tool('project_confirm', 'Apply the exact reviewed text-only project, funding, contribution, guild or support publication, edit or removal. Call only after the person has seen the signed-in account and exact preview and explicitly approved the change in chat.', {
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
      if (GUILD_ACTIONS.has(action)) {
        // The app's words for a guild's separate approval (rules/api.js).
        if (session?.sub !== ctx.did || !await hasGuildScope(session)) throw new ScopeRequiredError('Your guild needs a new approval. Sign in again, then prepare and review the change.');
        if (!canWrite()) throw new Error('This text approval is no longer available.');
        return GUILD_REMOVALS.has(action)
          ? guilds.remove(session, action, candidate, expectedCid, { canWrite })
          : guilds.publish(session, action, candidate, expectedCid, { canWrite });
      }
      if (GUILD_THEORY_ACTIONS.has(action)) {
        if (session?.sub !== ctx.did || !await hasGuildTheoryScope(session)) throw new ScopeRequiredError('Your guild needs a new approval. Sign in again, then prepare and review the change.');
        // A new theory has a diagram, so it is only ever approved in the browser.
        if (!canWrite() || action !== 'guild_theory_unpublish') throw new Error('This text approval is no longer available.');
        return projects.guildTheory.remove(session, action, candidate, expectedCid, { canWrite });
      }
      if (CONTRIBUTION_ACTIONS.has(action)) {
        if (session?.sub !== ctx.did || !await hasContributionScope(session)) {
          throw new ScopeRequiredError('Confirming your part needs a new approval. Sign in again, then prepare and review it.');
        }
        if (!canWrite()) throw new Error('This text approval is no longer available.');
        return action === 'contribution_publish'
          ? contributions.publish(session, action, candidate, expectedCid, { canWrite })
          : contributions.remove(session, action, candidate, expectedCid, { canWrite });
      }
      const needsFunding = FUNDING_ACTIONS.has(action) || candidate.fundingEntries?.length > 0 || candidate.leftBehind?.funding?.length > 0;
      if (session?.sub !== ctx.did || !await hasProjectScope(session) || (needsFunding && !await hasFundingScope(session))) {
        throw new ScopeRequiredError(needsFunding
          ? 'Sign in again with project and funding permissions, then prepare and review the change.'
          : 'Sign in again with project permissions, then prepare and review the change.');
      }
      if (!canWrite() || candidate.theory) throw new Error('This text approval is no longer available.');
      if (action === 'funding_publish') return funding.publish(session, action, candidate, expectedCid, { canWrite });
      if (action === 'funding_unpublish') return funding.remove(session, action, candidate, expectedCid, { canWrite });
      if (action === 'project_move') throw new Error('Moving a page is approved in the browser. Prepare it again with project_move.');
      if (HANDOVER_ACTIONS.has(action)) return handover.publish(session, action, candidate, expectedCid, { canWrite });
      if (PROJECT_FIELD_ACTIONS.has(action)) return projectFields.publish(session, action, candidate, expectedCid, { canWrite });
      return action === 'project_publish'
        ? projects.publish(session, action, candidate, expectedCid, { canWrite })
        : projects.remove(session, action, candidate, expectedCid, { canWrite });
    })),
    tool('project_publish_wait', 'Wait up to 50 seconds for the browser decision on a project or theory action with a confirmUrl. Call again after still_waiting, no faster than one call per response. On changes_requested, show the note as the person’s feedback, revise the draft and call project_publish again. Stop on approved, partial, cancelled or expired.', {
      pendingId,
    }, ['pendingId'], safe(({ pendingId }, ctx) => pending.wait(pendingId, {
      did: ctx.did, clientId: ctx.clientId, timeoutMs: waitTimeoutMs, signal: ctx.signal,
    }))),
    ...guildTools,
  ];
}
