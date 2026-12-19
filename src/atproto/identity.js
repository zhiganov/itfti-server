import { Lexicons } from '@atproto/lexicon';
import { createApi } from '../rules/api.js';
import { COLLECTION, RECORD_KEY } from '../rules/config.js';
import { recordUri, validateRecord } from '../rules/profile.js';
import { InvalidGuildRecord } from '../rules/guilds.js';
import { guardFetcher } from './safeFetch.js';

export { guardFetcher, isBlockedAddress } from './safeFetch.js';

// The name comes from the person's Bluesky profile, not the ItF record, so it
// has one owner. Bluesky caps it at 640 bytes; anything else is not a name.
const MAX_DISPLAY_NAME = 640;
export function cleanDisplayName(value) {
  if (typeof value !== 'string') return '';
  const clean = value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return Buffer.byteLength(clean) > MAX_DISPLAY_NAME ? '' : clean;
}

export class InvalidProfileError extends Error {
  constructor(options) {
    super('The published impact profile is invalid.', options);
    this.name = 'InvalidProfileError';
  }
}

const GET_RECORD_RESPONSE = 'org.itfti.getRecordResponse';
const responseLexicons = new Lexicons([{
  lexicon: 1,
  id: GET_RECORD_RESPONSE,
  defs: {
    main: {
      type: 'object',
      required: ['cid'],
      properties: { cid: { type: 'string', format: 'cid' } },
    },
  },
}]);
const hasValidCid = (reply) => responseLexicons.validate(GET_RECORD_RESPONSE, reply).success;

// Thin wrapper over the vendored app code, so identity checks and record
// validation stay identical to the app's. `fetcher` and `lookup` are injectable for tests.
export function createIdentity({ fetcher, lookup } = {}) {
  const fetch = guardFetcher(fetcher, lookup);
  const api = createApi(fetch);

  const resolveActor = (actor) => api.resolveDid(actor);

  async function readRecord(did) {
    // The vendored API keeps PDS discovery private. Capture only the successful
    // getRecord payload for this read, leaving discovery, parsing and the source
    // URL to the vendored code. Never infer validation failure from its error text.
    let reply;
    const reader = createApi(async (url, init) => {
      const response = await fetch(url, init);
      if (!response.ok) return response;
      const { pathname, searchParams } = new URL(url);
      if (!pathname.endsWith('/xrpc/com.atproto.repo.getRecord') ||
          searchParams.get('repo') !== did || searchParams.get('collection') !== COLLECTION ||
          searchParams.get('rkey') !== RECORD_KEY) return response;
      return {
        status: response.status,
        ok: response.ok,
        async json() {
          reply = await response.json();
          return reply;
        },
      };
    });

    let result;
    try {
      result = await reader.readRecord(did);
    } catch (err) {
      if (reply && reply.uri === recordUri(did) && hasValidCid(reply) && Object.hasOwn(reply, 'value')) {
        try {
          validateRecord(reply.value);
        } catch (cause) {
          throw new InvalidProfileError({ cause });
        }
      }
      throw err;
    }
    if (result.cid !== null && !hasValidCid(result)) {
      throw new Error('The account server returned an invalid record CID. Editing is disabled.');
    }
    return result;
  }

  async function readProfile(did) {
    const { record, cid, source } = await readRecord(did);
    if (!record) return null;
    let handle = did;
    let displayName = '';
    try {
      const found = await api.readIdentity(did);
      handle = found.handle;
      displayName = cleanDisplayName(found.displayName);
    } catch {
      // A missing Bluesky profile must not hide an index entry.
    }
    return { did, handle, displayName, record, cid, source };
  }

  // All of an account's valid projects, with its handle and display name, or
  // null when it holds none. Invalid records are left out by the vendored reader.
  async function readProjects(did) {
    const projects = await api.listProjects(did);
    if (!projects.length) return null;
    let handle = did;
    let displayName = '';
    try {
      const found = await api.readIdentity(did);
      handle = found.handle;
      displayName = cleanDisplayName(found.displayName);
    } catch {
      // A missing Bluesky profile must not hide the projects.
    }
    return { did, handle, displayName, projects: projects.map(({ key, record, cid }) => ({ key, record, cid })) };
  }

  // All of an account's valid funding records, or null when it holds none.
  async function readFunding(did) {
    const entries = await api.listFunding(did);
    if (!entries.length) return null;
    let handle = did;
    let displayName = '';
    try {
      const found = await api.readIdentity(did);
      handle = found.handle;
      displayName = cleanDisplayName(found.displayName);
    } catch {
      // A missing Bluesky profile must not hide the records.
    }
    return { did, handle, displayName, entries: entries.map(({ key, record, cid }) => ({ key, record, cid })) };
  }

  // All of an account's valid contribution records, or null when it holds none.
  // The index keeps only those that name a project page.
  async function readContributions(did) {
    const entries = await api.listContributions(did);
    if (!entries.length) return null;
    let handle = did;
    let displayName = '';
    try {
      const found = await api.readIdentity(did);
      handle = found.handle;
      displayName = cleanDisplayName(found.displayName);
    } catch {
      // A missing Bluesky profile must not hide the records.
    }
    return { did, handle, displayName, entries: entries.map(({ key, record, cid }) => ({ key, record, cid })) };
  }

  // A guild's supports records (#162) with its org.itfti.group record, or null
  // when it holds no valid supports. An invalid or missing guild record gives
  // `group: null`; any other failure to read it throws, keeping the old entry.
  async function readSupports(did) {
    const entries = await api.listSupports(did);
    if (!entries.length) return null;
    let group = null;
    try {
      group = (await api.readGroup(did)).record;
    } catch (err) {
      if (!(err instanceof InvalidGuildRecord)) throw err;
    }
    let handle = did;
    let displayName = '';
    try {
      const found = await api.readIdentity(did);
      handle = found.handle;
      displayName = cleanDisplayName(found.displayName);
    } catch {
      // A missing Bluesky profile must not hide the records.
    }
    return { did, handle, displayName, group, entries: entries.map(({ key, record, cid }) => ({ key, record, cid })) };
  }

  // Like readProfile, but also answers for a person with no record yet: { record: null, cid: null, source }.
  // Its source names the account server that would receive a write.
  const readTarget = readRecord;

  return { resolveActor, readProfile, readProjects, readFunding, readSupports, readContributions, readTarget, readIdentity: api.readIdentity };
}
