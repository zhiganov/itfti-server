// The tool registry. Each tool is { name, description, inputSchema, annotations,
// scopes, handler(args, ctx) }. Every tool needs sign-in; scopes are what the
// tool needs from it, sent to clients as securitySchemes.

import { DRAFT_FORMAT, parseProfileDraft, applyProfileDraft } from '../rules/draft.js';
import { makeRecord, recordsEqual, validateRecord } from '../rules/profile.js';
import { fieldsFrom } from '../rules/fields.js';
import { diffRecords } from '../confirm/diff.js';
import { createPending } from '../confirm/pending.js';
import { createApi, HandleNotFoundError, ProfileError } from '../rules/api.js';
import { guardFetcher } from '../atproto/safeFetch.js';
import { suppressedDids } from '../rules/moderation.js';
import { guardedSession } from '../auth/guarded-session.js';
import { profileUrl, projectUrl } from '../pageUrls.js';
import { TOOL_SCOPES } from '../auth/scope.js';

export class ToolError extends Error {}
// The sign-in this connection holds lacks a permission the tool needs: the
// handler answers with a scope challenge as well as the message.
export class ScopeRequiredError extends ToolError {}

const MAX_ACTOR = 253;
const MAX_QUERY = 200;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

// Minimal check against a tool's inputSchema: types and string lengths. Integer
// ranges are not rejected; handlers clamp them. Returns an error message or null.
export function validateArgs(schema, args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) return 'Arguments must be an object.';
  for (const key of schema.required || []) {
    if (args[key] === undefined) return `Missing required argument: ${key}.`;
  }
  for (const [key, spec] of Object.entries(schema.properties || {})) {
    const value = args[key];
    if (value === undefined) continue;
    if (spec.type === 'string') {
      if (typeof value !== 'string') return `${key} must be a string.`;
      if (spec.minLength && value.length < spec.minLength) return `${key} must not be empty.`;
      if (spec.maxLength && value.length > spec.maxLength) return `${key} must be at most ${spec.maxLength} characters.`;
    } else if (spec.type === 'integer') {
      if (typeof value !== 'number' || !Number.isInteger(value)) return `${key} must be an integer.`;
    }
  }
  return null;
}

const AT_PROJECT = /^at:\/\/([^/]+)\/org\.itfti\.project\/([^/?#]+)$/;

// project_get reads live from the account; project_search reads the index.
function buildProjectReadTools({ identity, projectIndex, projects, suppressed }) {
  const tools = [];
  if (projects) tools.push({
    name: 'project_get',
    description: 'Read a published ItF project by its at:// URI, with its newest theory of change and a list of earlier versions.',
    inputSchema: {
      type: 'object',
      properties: {
        uri: { type: 'string', minLength: 1, maxLength: 600, description: 'The project record URI: at://<DID or handle>/org.itfti.project/<key>.' },
      },
      required: ['uri'],
    },
    annotations: { title: 'Read a project', readOnlyHint: true, destructiveHint: false },
    scopes: TOOL_SCOPES.read,
    async handler({ uri }) {
      const match = AT_PROJECT.exec(uri.trim());
      if (!match) throw new ToolError('Use a project URI like at://<DID or handle>/org.itfti.project/<key>.');
      const [, actor, key] = match;
      let did;
      try {
        did = await identity.resolveActor(actor);
      } catch {
        throw new ToolError(`Could not find an account for ${actor}.`);
      }
      if (suppressed.has(did)) return 'No published ItF project at that address.';
      let found;
      try {
        found = await projects.readPublic(did, key);
      } catch (err) {
        throw new ToolError(err instanceof Error && err.message ? err.message : 'The project could not be read.');
      }
      if (!found) return 'No published ItF project at that address.';
      if (found.record.movedTo) return { uri: found.uri, movedTo: found.record.movedTo };
      const account = await projects.account(did);
      const [latest, ...earlier] = found.theories;
      return {
        uri: found.uri, url: projectUrl(did, key, account?.handle), account, cid: found.cid, project: found.record,
        theoryOfChange: latest ? {
          uri: latest.uri, cid: latest.cid, record: latest.record, text: projects.theoryText(latest.record),
        } : null,
        earlierVersions: earlier.map(({ uri: theoryUri, record }) => ({ uri: theoryUri, title: record.title, createdAt: record.createdAt })),
      };
    },
  });
  if (projectIndex) tools.push({
    name: 'project_search',
    description: 'Search the public index of ItF projects by text and areas of impact. Includes projects held by accounts without an ItF profile.',
    inputSchema: {
      type: 'object',
      properties: {
        q: { type: 'string', maxLength: MAX_QUERY, description: 'Optional text matched against project name, summary, the holder\'s handle and display name, and areas of impact.' },
        area: { type: 'string', maxLength: 800, description: 'Optional exact area of impact tag. Case, whitespace and Unicode NFC are normalised.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Results to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).` },
      },
    },
    annotations: { title: 'Search projects', readOnlyHint: true, destructiveHint: false },
    scopes: TOOL_SCOPES.read,
    async handler({ q, area, limit }) {
      const max = Math.min(MAX_LIMIT, Math.max(1, limit ?? DEFAULT_LIMIT));
      const { projects: found } = projectIndex.search({ q: q ?? '', ...(area !== undefined ? { area } : {}), limit: max });
      return {
        projects: found.map((p) => ({
          uri: p.uri,
          url: projectUrl(p.did, p.key, p.handle),
          did: p.did,
          handle: p.handle,
          name: p.record?.name,
          summary: p.record?.summary,
          status: p.record?.status ?? null,
          unclaimed: p.record?.unclaimed === true,
          areas: p.record?.areas ?? [],
          updatedAt: p.record?.updatedAt ?? p.record?.createdAt,
        })),
      };
    },
  });
  return tools;
}

// Who funds what (itfti-website#220): awarded funding across ItFtI, as projects
// state it. Amounts only as stated; nothing is estimated or added up.
function buildFundingReadTools({ fundingIndex }) {
  if (!fundingIndex) return [];
  return [{
    name: 'funding_search',
    description: 'List awarded funding across ItFtI, as projects state it in their own records: funder, project, programme, year, kind and amount when stated. Filter by funder website host, year or kind. Only funding someone has published on ItFtI; amounts are never estimated or added up.',
    inputSchema: {
      type: 'object',
      properties: {
        funder: { type: 'string', maxLength: 253, description: 'Optional funder website host, such as example.org.' },
        year: { type: 'integer', minimum: 1900, maximum: 2200, description: 'Optional year of the decision.' },
        kind: { type: 'string', maxLength: 32, description: 'Optional kind: grant, in-kind, prize, contract, equity, recoverable-grant, donation or incubation.' },
        limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Results to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).` },
      },
    },
    annotations: { title: 'Who funds what', readOnlyHint: true, destructiveHint: false },
    scopes: TOOL_SCOPES.read,
    async handler({ funder, year, kind, limit }) {
      const max = Math.min(MAX_LIMIT, Math.max(1, limit ?? DEFAULT_LIMIT));
      const { entries, total } = fundingIndex.ledger({ funder, year: year === undefined ? undefined : String(year), kind, limit: String(max) });
      return {
        total,
        entries: entries.map((e) => ({ ...e, projectUrl: projectUrl(e.did, e.project.key, e.handle) })),
        note: 'Awarded funding as projects state it on ItFtI. Not written by funders.',
      };
    },
  }];
}

// `suppressed` is the set of DIDs hidden by the operator; tests may pass their own.
// The project tools are included when a project index or reader is given.
export function buildReadTools({ identity, profileIndex, projectIndex, fundingIndex, projects, suppressed = suppressedDids }) {
  return [
    {
      name: 'profile_get',
      description: 'Read a published ItF profile by Bluesky handle or DID.',
      inputSchema: {
        type: 'object',
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: MAX_ACTOR, description: 'A handle (with or without @) or a DID.' },
        },
        required: ['actor'],
      },
      annotations: { title: 'Read a profile', readOnlyHint: true, destructiveHint: false },
      scopes: TOOL_SCOPES.read,
      async handler({ actor }) {
        const wanted = actor.trim().replace(/^@/, '');
        let did;
        try {
          did = await identity.resolveActor(wanted);
        } catch (err) {
          if (err instanceof HandleNotFoundError) throw new ToolError(err.message);
          throw new ToolError(`Could not check the account for ${wanted}. Check the handle or try again.`);
        }
        // A hidden DID is not served from the index and not read from its PDS either.
        if (suppressed.has(did)) return `No published ItF profile for ${wanted}.`;
        const found = await identity.readProfile(did);
        if (!found) return `No published ItF profile for ${wanted}.`;
        const { handle, displayName, record, cid, source } = found;
        return { did: found.did, handle, displayName, record, cid, source };
      },
    },
    {
      name: 'profile_search',
      description: 'Search the public index of ItF profiles by text and areas of impact.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: MAX_QUERY, description: 'Optional text matched against handle, display name, summary and areas of impact.' },
          area: { type: 'string', maxLength: 800, description: 'Optional exact area of impact tag. Case, whitespace and Unicode NFC are normalised.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Results to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).` },
        },
      },
      annotations: { title: 'Search profiles', readOnlyHint: true, destructiveHint: false },
      scopes: TOOL_SCOPES.read,
      async handler({ q, area, limit }) {
        const max = Math.min(MAX_LIMIT, Math.max(1, limit ?? DEFAULT_LIMIT));
        const { profiles } = profileIndex.search({ q: q ?? '', ...(area !== undefined ? { area } : {}), limit: max });
        return {
          profiles: profiles.map((p) => ({
            did: p.did,
            handle: p.handle,
            displayName: p.displayName,
            summary: p.record?.summary,
            areas: p.record?.areas ?? [],
            updatedAt: p.record?.updatedAt ?? p.record?.createdAt,
          })),
        };
      },
    },
    ...buildProjectReadTools({ identity, projectIndex, projects, suppressed }),
    ...buildFundingReadTools({ fundingIndex }),
  ];
}

const recordProblem = (err) => new ToolError(err instanceof Error && err.message ? err.message : 'That input was not accepted.');
const staleUpdate = 'Your profile changed since you reviewed it. Prepare a fresh draft and ask the person to approve the new changes.';
const checkProfile = 'The save could not be verified. Read the public profile before preparing another update.';
const noPublishingPermission = 'This connection cannot publish from chat. Allow text publishing when you sign in, or use browser confirmation.';
export const textApprovalId = { type: 'string', minLength: 43, maxLength: 43, description: 'The one-use approvalId returned with the exact text change.' };

export function buildAccountTools({ identity, auth, profileIndex, pending, publicBaseUrl, logger = console }) {
  const confirmUrl = (id) => `${publicBaseUrl}/confirm/${id}`;
  // Separate from browser confirmations. Reviewed drafts are short lived and
  // do not survive a restart. A restart never lets an old approval be replayed.
  const updates = createPending();
  const api = createApi(guardFetcher());
  const checkCid = (value) => {
    if (value !== null && (typeof value !== 'string' || !value || value.length > 200)) {
      throw new ToolError('expectedCid must be the value from profile_prepare_update, or null.');
    }
    return value;
  };
  const stage = (ctx, action, candidate, expectedCid) => updates.create({
    did: ctx.did, action, candidate, expectedCid,
    binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
  });
  const canPublish = (ctx, action, expectedCid) => action === 'publish' && expectedCid !== null
    ? auth.canPublishProfileUpdate?.(ctx) : auth.canPublishText?.(ctx);
  const profileTarget = async (did, current) => {
    const account = current ?? await identity.readIdentity?.(did)?.catch(() => null);
    return { did, handle: account?.handle ?? did, url: profileUrl(did, account?.handle) };
  };
  async function applyReviewed(id, action, ctx) {
    if (!auth.canPublishProfileUpdate?.(ctx) && !auth.canPublishText?.(ctx)) {
      throw new ToolError(noPublishingPermission);
    }
    const draft = updates.peek(id);
    if (!draft || draft.action !== action || draft.did !== ctx.did ||
        draft.binding.clientId !== ctx.clientId || draft.binding.grant !== ctx.profileUpdateGrant) {
      throw new ToolError('The reviewed change is unavailable for this connection. Prepare it and ask the person to approve it again.');
    }
    const canWrite = () => canPublish(ctx, action, draft.expectedCid);
    if (!canWrite()) throw new ToolError(noPublishingPermission);
    updates.take(id);

    const { did } = ctx;
    let current;
    try {
      current = await identity.readProfile(did);
    } catch {
      throw new ToolError('Could not check the current profile. Prepare the change again once the profile is available.');
    }
    if ((current?.cid ?? null) !== draft.expectedCid) throw new ToolError(staleUpdate);
    const session = await auth.restoreSession(did);
    if (session?.sub !== did) throw new ToolError('Sign in to this account again, then prepare and review the change.');
    if (!canWrite()) throw new ToolError(noPublishingPermission);

    const writer = guardedSession(session, canWrite);
    let written;
    let readBack;
    try {
      if (action === 'publish') written = await api.publish(writer, draft.candidate, draft.expectedCid);
      else await api.unpublish(writer, draft.expectedCid);
      readBack = await identity.readProfile(did);
    } catch (err) {
      if (err instanceof ProfileError && err.message.startsWith('This profile changed elsewhere')) {
        throw new ToolError(staleUpdate);
      }
      throw new ToolError(checkProfile);
    }
    if (action === 'unpublish') {
      if (readBack) throw new ToolError(checkProfile);
      profileIndex.remove(did);
      logger.info(`Profile removed in client for ${did}`);
      return { unpublished: true };
    }
    if (!readBack || readBack.cid !== written.cid || !recordsEqual(readBack.record, draft.candidate)) {
      throw new ToolError(checkProfile);
    }
    profileIndex.upsert({ did, handle: readBack.handle, record: readBack.record, cid: readBack.cid });
    logger.info(`Profile published in client for ${did}`);
    return { published: true, profileUrl: profileUrl(did, readBack.handle), cid: readBack.cid };
  }

  return [
    {
      name: 'profile_prepare_update',
      description: 'Prepare a change to the signed-in person’s ItFtI profile without writing. Show the profile handle and exact field-level diff. An updateId means the person can approve this update in chat. Wait for their explicit approval before publishing.',
      inputSchema: {
        type: 'object',
        properties: {
          changes: { type: 'object', description: 'Fields to change: summary (up to 300 graphemes), areas (areas of impact, array of strings), supportProfile, badge, reports (array). Fields left out stay as they are.' },
        },
        required: ['changes'],
      },
      annotations: { title: 'Prepare a profile update', readOnlyHint: true, destructiveHint: false },
      scopes: TOOL_SCOPES.profile,
      async handler({ changes }, ctx) {
        let current;
        try {
          current = await identity.readProfile(ctx.did);
        } catch {
          throw new ToolError('Could not read your current profile. Try again.');
        }
        let candidate;
        try {
          const parsed = parseProfileDraft(JSON.stringify({ format: DRAFT_FORMAT, changes }));
          const fields = applyProfileDraft(fieldsFrom(current?.record ?? null), parsed);
          const preserveAreas = !Object.hasOwn(parsed, 'areas') && current?.record && Object.hasOwn(current.record, 'areas');
          if (preserveAreas) fields.areas = '';
          candidate = makeRecord(fields, current?.record ?? null);
          // An unrelated update must not rewrite areas the person left out.
          if (preserveAreas) {
            candidate.areas = structuredClone(current.record.areas);
            validateRecord(candidate);
          }
        } catch (err) {
          throw recordProblem(err);
        }
        const diff = diffRecords(current?.record ?? null, candidate);
        const expectedCid = current?.cid ?? null;
        const profile = await profileTarget(ctx.did, current);
        const prepared = { profile, candidate, diff, expectedCid };
        if (!diff.length || !canPublish(ctx, 'publish', expectedCid)) return prepared;
        const update = stage(ctx, 'publish', candidate, expectedCid);
        return { ...prepared, updateId: update.id, expiresAt: update.expiresAt };
      },
    },
    {
      name: 'profile_publish_update',
      description: 'Publish the exact reviewed profile creation or edit. A publishing grant is required. Call only after the person has seen the account and diff and explicitly approved the change in chat. On a stale or expired draft, prepare it again and get fresh approval.',
      inputSchema: {
        type: 'object',
        properties: {
          updateId: { type: 'string', minLength: 43, maxLength: 43, description: 'The one-use updateId from profile_prepare_update.' },
        },
        required: ['updateId'],
      },
      annotations: { title: 'Publish a profile update', readOnlyHint: false, destructiveHint: true },
      scopes: TOOL_SCOPES.profile,
      handler: ({ updateId }, ctx) => applyReviewed(updateId, 'publish', ctx),
    },
    {
      name: 'profile_publish',
      description: 'Ask to publish a prepared profile. Returns a confirmUrl the person must open and approve in their browser. This tool never writes to their account.',
      inputSchema: {
        type: 'object',
        properties: {
          candidate: { type: 'object', description: 'The candidate record from profile_prepare_update.' },
          expectedCid: { type: ['string', 'null'], description: 'The expectedCid from profile_prepare_update (null if no profile exists yet).' },
        },
        required: ['candidate', 'expectedCid'],
      },
      annotations: { title: 'Publish a profile', readOnlyHint: false, destructiveHint: true },
      scopes: TOOL_SCOPES.profile,
      async handler({ candidate, expectedCid }, ctx) {
        const cid = checkCid(expectedCid);
        let record;
        try {
          record = validateRecord(structuredClone(candidate));
        } catch (err) {
          throw recordProblem(err);
        }
        const { id, expiresAt } = pending.create({ did: ctx.did, action: 'publish', candidate: record, expectedCid: cid, binding: { clientId: ctx.clientId } });
        logger.info(`Pending publish created for ${ctx.did}`);
        return { confirmUrl: confirmUrl(id), expiresAt };
      },
    },
    {
      name: 'profile_unpublish',
      description: 'Prepare removal of the published profile without writing. If an approvalId is returned, show the exact profile and ask for explicit approval in chat before calling profile_confirm_removal. Otherwise the person approves via confirmUrl in their browser.',
      inputSchema: {
        type: 'object',
        properties: {
          expectedCid: { type: 'string', minLength: 1, maxLength: 200, description: 'The cid of the profile to remove, from profile_get or profile_prepare_update.' },
        },
        required: ['expectedCid'],
      },
      annotations: { title: 'Remove a profile', readOnlyHint: false, destructiveHint: true },
      scopes: TOOL_SCOPES.profile,
      async handler({ expectedCid }, ctx) {
        const cid = checkCid(expectedCid);
        if (auth.canPublishText?.(ctx)) {
          const current = await identity.readProfile(ctx.did);
          if (!current || current.cid !== cid) throw new ToolError(staleUpdate);
          const { id, expiresAt } = stage(ctx, 'unpublish', null, cid);
          return { profile: await profileTarget(ctx.did, current), diff: diffRecords(current.record, null), expectedCid: cid, approvalId: id, expiresAt };
        }
        const { id, expiresAt } = pending.create({ did: ctx.did, action: 'unpublish', candidate: null, expectedCid: cid, binding: { clientId: ctx.clientId } });
        logger.info(`Pending unpublish created for ${ctx.did}`);
        return { confirmUrl: confirmUrl(id), expiresAt };
      },
    },
    {
      name: 'profile_confirm_removal',
      description: 'Remove the exact reviewed profile prepared by profile_unpublish. Call only after the person has seen the account and removal preview and explicitly approved it in chat.',
      inputSchema: { type: 'object', properties: { approvalId: textApprovalId }, required: ['approvalId'] },
      annotations: { title: 'Confirm profile removal', readOnlyHint: false, destructiveHint: true },
      scopes: TOOL_SCOPES.profile,
      handler: ({ approvalId }, ctx) => applyReviewed(approvalId, 'unpublish', ctx),
    },
    {
      name: 'profile_revoke_publishing',
      description: 'Remove publishing permission for the signed-in connection and invalidate its drafts. Keep the connection signed in for reads, drafts and browser-confirmed updates.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: 'Revoke publishing permission', readOnlyHint: false, destructiveHint: false },
      scopes: TOOL_SCOPES.read,
      async handler(args, ctx) {
        if (!await auth.revokeProfileUpdates?.(ctx)) {
          throw new ToolError('Could not confirm this connection’s publishing permission was revoked. Check the current connection and try again.');
        }
        return { publishingRevoked: true };
      },
    },
    {
      name: 'profile_sign_out',
      description: 'End the ItFtI sign-in for this account and report whether Bluesky acknowledged revocation.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { title: 'Sign out', readOnlyHint: false, destructiveHint: false },
      scopes: TOOL_SCOPES.read,
      async handler(args, ctx) {
        pending.removeAll(ctx.did);
        const { remoteRevoked, remoteRevocation } = await auth.signOut(ctx.did);
        logger.info(`Signed out ${ctx.did} (Bluesky revocation ${remoteRevoked ? 'acknowledged' : 'unconfirmed'})`);
        const result = { signedOut: true, remoteRevoked, remoteRevocation };
        if (!remoteRevoked) {
          result.note = 'You’re signed out of ItFtI. Revocation of all known Bluesky sessions was not confirmed. You can remove any remaining ItFtI sessions in Bluesky’s Connected Apps.';
        }
        return result;
      },
    },
  ];
}
