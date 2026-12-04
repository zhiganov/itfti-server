// The tool registry. Each tool is { name, description, inputSchema, annotations,
// requiresAuth, handler(args, ctx) }. Later tasks add tools to this array.

import { DRAFT_FORMAT, parseProfileDraft, applyProfileDraft } from '../rules/draft.js';
import { makeRecord, recordsEqual, validateRecord } from '../rules/profile.js';
import { fieldsFrom } from '../rules/fields.js';
import { diffRecords } from '../confirm/diff.js';
import { createPending } from '../confirm/pending.js';
import { createApi, ProfileError } from '../rules/api.js';
import { guardFetcher } from '../atproto/safeFetch.js';
import { suppressedDids } from '../rules/moderation.js';

export class ToolError extends Error {}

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

// `suppressed` is the set of DIDs hidden by the operator; tests may pass their own.
export function buildReadTools({ identity, profileIndex, suppressed = suppressedDids }) {
  return [
    {
      name: 'profile_get',
      description: 'Read a published ItF profile by Bluesky handle or DID. No sign-in needed.',
      inputSchema: {
        type: 'object',
        properties: {
          actor: { type: 'string', minLength: 1, maxLength: MAX_ACTOR, description: 'A handle (with or without @) or a DID.' },
        },
        required: ['actor'],
      },
      annotations: { readOnlyHint: true },
      requiresAuth: false,
      async handler({ actor }) {
        const wanted = actor.trim().replace(/^@/, '');
        let did;
        try {
          did = await identity.resolveActor(wanted);
        } catch {
          throw new ToolError(`Could not find an account for ${wanted}.`);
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
      description: 'Search the public index of ItF profiles by text and areas of impact. No sign-in needed.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: MAX_QUERY, description: 'Optional text matched against handle, display name, summary and areas of impact.' },
          area: { type: 'string', maxLength: 800, description: 'Optional exact area of impact tag. Case, whitespace and Unicode NFC are normalised.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Results to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).` },
        },
      },
      annotations: { readOnlyHint: true },
      requiresAuth: false,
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
  ];
}

const recordProblem = (err) => new ToolError(err instanceof Error && err.message ? err.message : 'That input was not accepted.');
const publicProfileUrl = (did) => `https://app.itfti.org/profile/${encodeURIComponent(did)}`;
const staleUpdate = 'Your profile changed since you reviewed it. Prepare a fresh draft and ask the person to approve the new changes.';
const checkProfile = 'The save could not be verified. Read the public profile before preparing another update.';
const noPublishingPermission = 'This connection cannot publish from chat. At sign-in, choose Allow updates in this connection, or use browser confirmation.';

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
      annotations: { readOnlyHint: true },
      requiresAuth: true,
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
        const profile = { did: ctx.did, handle: current?.handle ?? ctx.did, url: publicProfileUrl(ctx.did) };
        const prepared = { profile, candidate, diff, expectedCid };
        if (!expectedCid || !diff.length || !auth.canPublishProfileUpdate?.(ctx)) return prepared;
        const update = updates.create({
          did: ctx.did,
          action: 'publish',
          candidate,
          expectedCid,
          binding: { clientId: ctx.clientId, grant: ctx.profileUpdateGrant },
        });
        return { ...prepared, updateId: update.id, expiresAt: update.expiresAt };
      },
    },
    {
      name: 'profile_publish_update',
      description: 'Publish the exact reviewed update to an existing public profile. A publishing grant is required. Call only after the person has seen the account and diff and explicitly approved this update in chat. On a stale or expired draft, prepare it again and get fresh approval.',
      inputSchema: {
        type: 'object',
        properties: {
          updateId: { type: 'string', minLength: 43, maxLength: 43, description: 'The one-use updateId from profile_prepare_update.' },
        },
        required: ['updateId'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      requiresAuth: true,
      async handler({ updateId }, ctx) {
        if (!auth.canPublishProfileUpdate?.(ctx)) throw new ToolError(noPublishingPermission);
        const update = updates.peek(updateId);
        if (!update || update.did !== ctx.did || update.binding.clientId !== ctx.clientId || update.binding.grant !== ctx.profileUpdateGrant) {
          throw new ToolError('The reviewed update is unavailable for this connection. Prepare the update and ask the person to approve it again.');
        }
        updates.take(updateId);
        const { did } = ctx;
        let current;
        try {
          current = await identity.readProfile(did);
        } catch {
          throw new ToolError('Could not check the current profile. Prepare the update again once the profile is available.');
        }
        if (current?.cid !== update.expectedCid) throw new ToolError(staleUpdate);

        const session = await auth.restoreSession(did);
        if (session?.sub !== did) throw new ToolError('Sign in to this account again, then prepare and review the update.');
        if (!auth.canPublishProfileUpdate(ctx)) throw new ToolError(noPublishingPermission);

        let written;
        let readBack;
        try {
          written = await api.publish(session, update.candidate, update.expectedCid);
          readBack = await identity.readProfile(did);
        } catch (err) {
          if (err instanceof ProfileError && err.message.startsWith('This profile changed elsewhere')) {
            throw new ToolError(staleUpdate);
          }
          throw new ToolError(checkProfile);
        }
        if (!readBack || readBack.cid !== written.cid || !recordsEqual(readBack.record, update.candidate)) {
          throw new ToolError(checkProfile);
        }
        profileIndex.upsert({ did, handle: readBack.handle, record: readBack.record, cid: readBack.cid });
        logger.info(`Profile update published in client for ${did}`);
        return { published: true, profileUrl: publicProfileUrl(did), cid: readBack.cid };
      },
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
      annotations: { readOnlyHint: false, destructiveHint: true },
      requiresAuth: true,
      async handler({ candidate, expectedCid }, ctx) {
        const cid = checkCid(expectedCid);
        let record;
        try {
          record = validateRecord(structuredClone(candidate));
        } catch (err) {
          throw recordProblem(err);
        }
        const { id, expiresAt } = pending.create({ did: ctx.did, action: 'publish', candidate: record, expectedCid: cid });
        logger.info(`Pending publish created for ${ctx.did}`);
        return { confirmUrl: confirmUrl(id), expiresAt };
      },
    },
    {
      name: 'profile_unpublish',
      description: 'Ask to remove the published profile. Returns a confirmUrl the person must open and approve in their browser. This tool never writes to their account.',
      inputSchema: {
        type: 'object',
        properties: {
          expectedCid: { type: 'string', minLength: 1, maxLength: 200, description: 'The cid of the profile to remove, from profile_get or profile_prepare_update.' },
        },
        required: ['expectedCid'],
      },
      annotations: { readOnlyHint: false, destructiveHint: true },
      requiresAuth: true,
      async handler({ expectedCid }, ctx) {
        const { id, expiresAt } = pending.create({ did: ctx.did, action: 'unpublish', candidate: null, expectedCid: checkCid(expectedCid) });
        logger.info(`Pending unpublish created for ${ctx.did}`);
        return { confirmUrl: confirmUrl(id), expiresAt };
      },
    },
    {
      name: 'profile_revoke_publishing',
      description: 'Remove publishing permission for the signed-in connection and invalidate its drafts. Keep the connection signed in for reads, drafts and browser-confirmed updates.',
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: false },
      requiresAuth: true,
      async handler(args, ctx) {
        if (!await auth.revokeProfileUpdates?.(ctx)) {
          throw new ToolError('Could not confirm this connection’s publishing permission was revoked. Check the current connection and try again.');
        }
        return { publishingRevoked: true };
      },
    },
    {
      name: 'profile_sign_out',
      description: "Sign the person out: revoke this server's access to their account and delete the stored session.",
      inputSchema: { type: 'object', properties: {} },
      annotations: { readOnlyHint: false },
      requiresAuth: true,
      async handler(args, ctx) {
        pending.removeAll(ctx.did);
        const { remoteRevoked } = await auth.signOut(ctx.did);
        logger.info(`Signed out ${ctx.did} (remote revoke ${remoteRevoked ? 'done' : 'not done'})`);
        const result = { signedOut: true, remoteRevoked };
        if (!remoteRevoked) result.note = 'The stored session was deleted here, but the access could not be revoked at your account server. You can remove it in your Bluesky settings.';
        return result;
      },
    },
  ];
}
