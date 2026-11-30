// The tool registry. Each tool is { name, description, inputSchema, annotations,
// requiresAuth, handler(args, ctx) }. Later tasks add tools to this array.

import { DRAFT_FORMAT, parseProfileDraft, applyProfileDraft } from '../rules/draft.js';
import { makeRecord, validateRecord } from '../rules/profile.js';
import { fieldsFrom } from '../rules/fields.js';
import { diffRecords } from '../confirm/diff.js';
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
        const { handle, record, cid, source } = found;
        return { did: found.did, handle, record, cid, source };
      },
    },
    {
      name: 'profile_search',
      description: 'Search the public index of ItF profiles. No sign-in needed.',
      inputSchema: {
        type: 'object',
        properties: {
          q: { type: 'string', maxLength: MAX_QUERY, description: 'Optional text matched against handle, summary and areas.' },
          limit: { type: 'integer', minimum: 1, maximum: MAX_LIMIT, description: `Results to return, 1 to ${MAX_LIMIT} (default ${DEFAULT_LIMIT}).` },
        },
      },
      annotations: { readOnlyHint: true },
      requiresAuth: false,
      async handler({ q, limit }) {
        const max = Math.min(MAX_LIMIT, Math.max(1, limit ?? DEFAULT_LIMIT));
        const { profiles } = profileIndex.search({ q: q ?? '', limit: max });
        return {
          profiles: profiles.map((p) => ({
            did: p.did,
            handle: p.handle,
            summary: p.record?.summary,
            areas: p.record?.areas ?? [],
            updatedAt: p.record?.updatedAt ?? p.record?.createdAt,
          })),
        };
      },
    },
  ];
}

const PREPARE_NOTE = 'Nothing is written until the person opens the confirmation link and clicks Confirm in their browser.';

const recordProblem = (err) => new ToolError(err instanceof Error && err.message ? err.message : 'That input was not accepted.');

export function buildAccountTools({ identity, auth, pending, publicBaseUrl, logger = console }) {
  const confirmUrl = (id) => `${publicBaseUrl}/confirm/${id}`;
  const checkCid = (value) => {
    if (value !== null && (typeof value !== 'string' || !value || value.length > 200)) {
      throw new ToolError('expectedCid must be the value from profile_prepare_update, or null.');
    }
    return value;
  };

  return [
    {
      name: 'profile_prepare_update',
      description: `Prepare a change to the signed-in person's ItFtI profile. Returns the candidate record, a field-level diff and expectedCid. ${PREPARE_NOTE}`,
      inputSchema: {
        type: 'object',
        properties: {
          changes: { type: 'object', description: 'Fields to change: summary, areas (array of strings), supportProfile, badge, reports (array). Fields left out stay as they are.' },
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
          candidate = makeRecord(fields, current?.record ?? null);
        } catch (err) {
          throw recordProblem(err);
        }
        return { candidate, diff: diffRecords(current?.record ?? null, candidate), expectedCid: current?.cid ?? null };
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
