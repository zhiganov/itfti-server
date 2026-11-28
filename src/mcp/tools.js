// The tool registry. Each tool is { name, description, inputSchema, annotations,
// requiresAuth, handler(args, ctx) }. Later tasks add tools to this array.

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

export function buildReadTools({ identity, profileIndex }) {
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
