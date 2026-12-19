import { TID } from '@atproto/common-web';
import { validateCidString } from '@atproto/lex-data';
import { isValidNsid, isValidTid } from '@atproto/syntax';
import { APPVIEW, CERTIFIED_COLLECTIONS, COLLECTION, RECORD_KEY } from './config.js';
import { httpsUrl, normaliseArea, recordsEqual, validDid, recordUri, validateRecord } from './profile.js';
import { boundedFetch } from './transport.js';
import { forgetHandle, normaliseHandle, rememberHandle, validHandle } from './addresses.js';
import { GROUP, GROUP_KEY, guildRecordUri, InvalidGuildRecord, SUPPORTS, supportEnded, supportedPage, validateGroupRecord, validateSupportsRecord } from './guilds.js';
import { contributorHidden, suppressedDids } from './moderation.js';
import { allowsNewTheory, CONTRIBUTION, guildSubject, INFERRED_ON_CLAIMED, INFERRED_ON_GUILD, STATED_ON_UNCLAIMED, FUNDING, InvalidProjectRecord, PROJECT, THEORY, recordRef, validRkey, validateProjectRecord } from './projects.js';

export class ProfileError extends Error {
  constructor(message, { mustReload = false } = {}) {
    super(message);
    this.mustReload = mustReload;
  }
}

// A handle no account has now, or one its account doesn't confirm.
export class HandleNotFoundError extends Error {}

export class ProjectWriteError extends Error {
  constructor(message, { code = 'WriteRefused', mustReload = false, uncertain = false } = {}) {
    super(message);
    this.code = code;
    this.mustReload = mustReload;
    this.uncertain = uncertain;
  }
}

export class ProjectPermissionError extends ProjectWriteError {
  constructor(message = 'Projects need a new approval. Sign in again to make this change.') {
    super(message, { code: 'ProjectPermissionRequired' });
  }
}

const fundingPermission = () => new ProjectPermissionError('Funding needs a new approval. Sign in again to add or change funding.');
// The approval wording Your part uses: a guild's records are a separate approval.
const guildPermission = () => new ProjectPermissionError('This needs a new approval.');
const contributionPermission = () => new ProjectPermissionError('Confirming your part needs a new approval. Sign in again to publish it.');

const repoActions = ['create', 'update', 'delete'];
const validCid = (cid) => typeof cid === 'string' && validateCidString(cid);
const PROFILE_INDEX = 'https://mcp.itfti.org';
export const FUNDING_DOWNLOADS = { csv: `${PROFILE_INDEX}/api/funding/download.csv`, json: `${PROFILE_INDEX}/api/funding/download.json` };
// A guild page lists at most this many supports: three pages of 100.
export const MAX_SUPPORTS = 300;

export function newProjectKey() {
  return TID.nextStr();
}

export function hasProjectScope(session) {
  return hasRepoScope(session, [PROJECT, THEORY]);
}

// Funding is a separate approval, so earlier sign-ins keep working for projects.
export function hasFundingScope(session) {
  return hasRepoScope(session, [FUNDING]);
}

// Your own contributions are a separate approval too.
// Writing an organisation profile needs Certified's three collections (#136).
export function hasCertifiedScope(session) {
  return hasRepoScope(session, CERTIFIED_COLLECTIONS);
}

export class CertifiedPermissionError extends ProjectWriteError {
  constructor() {
    super('Your organisation profile needs a new approval. Sign in again to save it.', { code: 'CertifiedPermissionRequired' });
  }
}

export function hasContributionScope(session) {
  return hasRepoScope(session, [CONTRIBUTION]);
}

// A guild's own record and its supports records are one more approval (#162).
export function hasGuildScope(session) {
  return hasRepoScope(session, [GROUP, SUPPORTS]);
}

// A guild's theory of change (#178): the guild's approval and the theory's.
export function hasGuildTheoryScope(session) {
  return hasRepoScope(session, [GROUP, SUPPORTS, THEORY]);
}

async function hasRepoScope(session, wanted) {
  let token;
  try {
    // OAuthSession.getTokenInfo() uses the current token, refreshing if needed.
    token = await session?.getTokenInfo();
  } catch {
    return false;
  }
  if (typeof token?.scope !== 'string' || token.expired || (token.sub && token.sub !== session.sub)) return false;

  const granted = new Map(wanted.map(collection => [collection, new Set()]));
  for (const scope of token.scope.split(' ')) {
    const match = /^repo(?::([^?]+))?(?:\?(.*))?$/.exec(scope);
    if (!match) continue;
    const [, positional, query] = match;
    const params = new URLSearchParams(query);
    if ([...params.keys()].some(key => key !== 'action' && key !== 'collection')) continue;
    if (positional && params.has('collection')) continue;
    let collections;
    try { collections = positional ? [decodeURIComponent(positional)] : params.getAll('collection'); }
    catch { continue; }
    if (collections.some(collection => collection !== '*' && !isValidNsid(collection))) continue;
    const actions = params.has('action') ? params.getAll('action') : repoActions;
    if (actions.some(action => !repoActions.includes(action))) continue;

    for (const [collection, allowed] of granted) {
      if (collections.includes(collection) || collections.includes('*')) {
        for (const action of actions) allowed.add(action);
      }
    }
  }
  return [...granted.values()].every(actions => actions.size === repoActions.length);
}

const writeUncertain = () => new ProjectWriteError('The account server did not confirm the change. Reload the record before trying again.',
  { code: 'WriteUncertain', mustReload: true, uncertain: true });

function postRecord(session, action, body) {
  return session.fetchHandler(`/xrpc/com.atproto.repo.${action}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body, signal: AbortSignal.timeout(15000),
  });
}

function pdsRequestUrl(pds, method, query) {
  const url = new URL(pds);
  const basePath = url.pathname.replace(/\/$/, '');
  url.pathname = `${basePath}/xrpc/com.atproto.repo.${method}`;
  url.search = query.toString();
  return url.href;
}

export function createApi(fetcher = boundedFetch, { reuseDidDocuments = false } = {}) {
  // The browser client is long-lived. Only the share function opts in, with
  // one client per request to keep identity and PDS selection consistent.
  const didDocuments = reuseDidDocuments ? new Map() : null;

  async function read(url) {
    const response = await fetcher(url, { cache: 'no-store', credentials: 'omit' });
    let data;
    try { data = await response.json(); } catch { throw new Error('The account server returned unreadable data. Try loading again.'); }
    return { response, data };
  }

  async function listAreas() {
    const { response, data } = await read(`${PROFILE_INDEX}/api/areas`);
    if (!response.ok || !Array.isArray(data?.areas)) throw new Error('Area suggestions are unavailable.');
    const tags = data.areas.map(entry => typeof entry?.area === 'string' ? normaliseArea(entry.area) : '');
    return [...new Set(tags.filter(Boolean))];
  }

  async function profilesByArea(input, cursor = null) {
    const area = normaliseArea(input);
    // The index ignores an empty filter and would return unrelated profiles.
    if (!area) throw new Error('Choose an area of impact.');
    const query = new URLSearchParams({ area, limit: '12' });
    if (cursor) query.set('cursor', cursor);
    const { response, data } = await read(`${PROFILE_INDEX}/api/profiles?${query}`);
    if (!response.ok || !Array.isArray(data?.profiles) ||
      !(data.cursor === null || (typeof data.cursor === 'string' && data.cursor))) {
      throw new Error('The profile index is unavailable.');
    }
    return { profiles: data.profiles, cursor: data.cursor };
  }

  async function projectsByArea(input, cursor = null) {
    const area = normaliseArea(input);
    if (!area) throw new Error('Choose an area of impact.');
    const query = new URLSearchParams({ area, limit: '12' });
    if (cursor) query.set('cursor', cursor);
    const { response, data } = await read(`${PROFILE_INDEX}/api/projects?${query}`);
    if (!response.ok || !Array.isArray(data?.projects) ||
      !(data.cursor === null || (typeof data.cursor === 'string' && data.cursor))) {
      throw new Error('The project index is unavailable.');
    }
    return { projects: data.projects, cursor: data.cursor };
  }

  // Pages that say who needs to act: offered to an account, started from a
  // page, or naming an account. The index can lag the account servers, so
  // callers check a page again before acting on it.
  async function projectsWhere(filters) {
    const query = new URLSearchParams({ limit: '100' });
    for (const name of ['offeredTo', 'movedFrom', 'contributor', 'readingsBy']) if (filters[name]) query.set(name, filters[name]);
    const { response, data } = await read(`${PROFILE_INDEX}/api/projects?${query}`);
    if (!response.ok || !Array.isArray(data?.projects)) throw new Error('The project index is unavailable.');
    // Check each record matches, in case the index doesn't know a filter.
    return data.projects.filter(({ record }) => record
      && (!filters.offeredTo || record.offeredTo === filters.offeredTo)
      && (!filters.movedFrom || record.movedFrom === filters.movedFrom)
      && (!filters.contributor || (Array.isArray(record.contributors) && record.contributors.includes(filters.contributor)))
      && (!filters.readingsBy || (Array.isArray(record.readings)
        && record.readings.some((ref) => typeof ref?.uri === 'string' && ref.uri.startsWith(`at://${filters.readingsBy}/${THEORY}/`)))));
  }

  // Who funds what (#220): awarded funding across ItFtI, a page at a time.
  async function fundingLedger({ funder = '', year = '', kind = '', cursor = null } = {}) {
    const query = new URLSearchParams({ limit: '20' });
    if (funder) query.set('funder', funder);
    if (year) query.set('year', year);
    if (kind) query.set('kind', kind);
    if (cursor) query.set('cursor', cursor);
    const { response, data } = await read(`${PROFILE_INDEX}/api/funding?${query}`);
    if (!response.ok || !Array.isArray(data?.entries) ||
      !(data.cursor === null || (typeof data.cursor === 'string' && data.cursor))) {
      throw new Error('The funding index is unavailable.');
    }
    const filters = data.filters || {};
    return {
      entries: data.entries,
      cursor: data.cursor,
      filters: {
        funders: (Array.isArray(filters.funders) ? filters.funders : [])
          .filter((f) => typeof f?.host === 'string' && /^[a-z0-9.-]{1,253}$/.test(f.host) && typeof f.name === 'string')
          .map((f) => ({ host: f.host, name: f.name.trim().slice(0, 300) || f.host })),
        years: (Array.isArray(filters.years) ? filters.years : []).filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2200),
        kinds: (Array.isArray(filters.kinds) ? filters.kinds : []).filter((k) => typeof k === 'string' && /^[a-z-]{1,32}$/.test(k)),
      },
    };
  }

  async function fundingByFunder(host, cursor = null) {
    const query = new URLSearchParams({ limit: '12' });
    if (cursor) query.set('cursor', cursor);
    const { response, data } = await read(`${PROFILE_INDEX}/api/funders/${encodeURIComponent(host)}?${query}`);
    if (!response.ok || !Array.isArray(data?.entries) ||
      !(data.cursor === null || (typeof data.cursor === 'string' && data.cursor))) {
      throw new Error('The funding index is unavailable.');
    }
    const name = typeof data.funder?.name === 'string' ? data.funder.name.trim().slice(0, 300) : '';
    let website = '';
    try {
      const url = new URL(data.funder?.website);
      if (url.protocol === 'https:' && url.origin === data.funder.website) website = url.origin;
    } catch { /* No usable website: the page falls back to the host. */ }
    return { name, website, entries: data.entries, cursor: data.cursor };
  }

  // Guilds that say they support a project page, for its "Supported by"
  // line (#162, slice 3). The index lists one support per guild; each record
  // is checked again here, and only ongoing supports of this page are kept.
  // The index's handle isn't verified, so it names a guild but never goes
  // into the handle cache that page addresses use.
  async function supportsFor(projectUri, now = Date.now()) {
    const page = recordRef(projectUri, PROJECT);
    if (!page || !validDid(page.actor)) throw new Error('Use a project record address.');
    const { response, data } = await read(`${PROFILE_INDEX}/api/supports?${new URLSearchParams({ project: projectUri })}`);
    if (!response.ok || !Array.isArray(data?.supports)) throw new Error('The supports index is unavailable.');
    const seen = new Set();
    const guilds = [];
    for (const entry of data.supports) {
      const did = entry?.did;
      if (!validDid(did) || seen.has(did) || suppressedDids.has(did)) continue;
      if (recordRef(entry.uri, SUPPORTS)?.actor !== did) continue;
      try { validateSupportsRecord(entry.record); } catch { continue; }
      if (supportedPage(entry.record)?.uri !== projectUri || supportEnded(entry.record, now)) continue;
      seen.add(did);
      const handle = typeof entry.handle === 'string' ? entry.handle.toLowerCase() : '';
      const name = typeof entry.guild?.name === 'string' ? entry.guild.name.trim().slice(0, 1200) : '';
      guilds.push({ did, uri: entry.uri, handle: validHandle(handle) ? handle : '', name, record: entry.record });
    }
    return guilds;
  }

  // People who say they worked on a page this account holds (#202): their
  // own contribution records, from the index, newest first. The index leaves
  // out people a page already names; each entry is checked again here, and
  // callers check the live page before showing one. As with supportsFor, the
  // index's handle names a person but never goes into the handle cache.
  async function contributionsFor(holderDid) {
    if (!validDid(holderDid)) throw new Error('Use an account DID.');
    const { response, data } = await read(`${PROFILE_INDEX}/api/contributions?${new URLSearchParams({ holder: holderDid })}`);
    if (!response.ok || !Array.isArray(data?.contributions)) throw new Error('The contributions index is unavailable.');
    const seen = new Set();
    const found = [];
    for (const entry of data.contributions) {
      const did = entry?.did;
      if (!validDid(did) || did === holderDid || suppressedDids.has(did)) continue;
      if (recordRef(entry.uri, CONTRIBUTION)?.actor !== did || seen.has(entry.uri)) continue;
      try { validateProjectRecord(CONTRIBUTION, entry.record); } catch { continue; }
      const projectUri = entry.record.project?.uri;
      if (recordRef(projectUri, PROJECT)?.actor !== holderDid || contributorHidden(projectUri, did)) continue;
      seen.add(entry.uri);
      const handle = typeof entry.handle === 'string' ? entry.handle.toLowerCase() : '';
      const displayName = typeof entry.displayName === 'string' ? entry.displayName.trim().slice(0, 640) : '';
      found.push({ did, uri: entry.uri, cid: validCid(entry.cid) ? entry.cid : '', projectUri, handle: validHandle(handle) ? handle : '', displayName, record: entry.record });
    }
    return found;
  }

  async function resolveDid(input) {
    const value = input.trim().replace(/^@/, '');
    if (validDid(value)) return value;
    if (value.length > 253 || !/^(?=.{3,}$)[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(value)) {
      throw new Error('Enter a full handle, such as name.bsky.social.');
    }
    const { response, data } = await read(`${APPVIEW}/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(value)}`);
    // The appview answers 400 for a handle no account has; other failures may pass.
    if (!response.ok && response.status !== 400 && response.status !== 404) throw new Error('The handle couldn’t be checked. Try again.');
    if (!response.ok || !validDid(data.did)) throw new HandleNotFoundError('No account has that handle. Check its spelling.');
    // Authenticate the reverse direction too: a handle must be listed by its DID.
    const doc = await didDocument(data.did);
    if (!(doc.alsoKnownAs || []).includes(`at://${value.toLowerCase()}`)) throw new HandleNotFoundError('That handle doesn’t point back to its account, so it can’t be trusted. Check it with its owner.');
    // Verified both ways, so page addresses can use it (#163).
    rememberHandle(data.did, value);
    return data.did;
  }

  function didDocument(did) {
    if (!didDocuments) return fetchDidDocument(did);
    if (!didDocuments.has(did)) didDocuments.set(did, fetchDidDocument(did));
    return didDocuments.get(did);
  }

  async function fetchDidDocument(did) {
    if (!validDid(did)) throw new Error('This profile URL does not contain a valid DID.');
    let url = `https://plc.directory/${encodeURIComponent(did)}`;
    if (did.startsWith('did:web:')) {
      const [host, ...path] = did.slice(8).split(':').map(decodeURIComponent);
      url = `https://${host}/${path.length ? path.map(encodeURIComponent).join('/') : '.well-known'}/did.json`;
    }
    const { response, data } = await read(url);
    if (!response.ok || data.id !== did) throw new Error('The account identity could not be verified. Try loading again.');
    return data;
  }

  async function pdsFor(did) {
    const doc = await didDocument(did);
    const service = (doc.service || []).find((entry) =>
      entry.type === 'AtprotoPersonalDataServer' && [ '#atproto_pds', `${did}#atproto_pds` ].includes(entry.id)
    );
    if (!service || typeof service.serviceEndpoint !== 'string') throw new Error('This account does not advertise a personal data server.');
    const endpoint = httpsUrl(service.serviceEndpoint, 'Account server');
    if (endpoint.includes('?') || endpoint.includes('#')) {
      throw new Error('The account server address must not contain a query or fragment.');
    }
    return endpoint;
  }

  async function readRecord(did) {
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection: COLLECTION, rkey: RECORD_KEY });
    const source = pdsRequestUrl(pds, 'getRecord', query);
    const { response, data } = await read(source);
    if ([400, 404].includes(response.status) && data.error === 'RecordNotFound') return { record: null, cid: null, source };
    if (!response.ok) throw new Error('The impact record could not be loaded. Try again before editing.');
    if (data.uri !== recordUri(did) || typeof data.cid !== 'string' || !data.cid) {
      throw new Error('The account server returned a different record. Editing is disabled.');
    }
    return { record: validateRecord(data.value), cid: data.cid, source };
  }

  // Suggestions for finding an account by name or handle. The caller still
  // resolves and verifies the chosen handle.
  async function searchAccounts(query, signal) {
    const url = `${APPVIEW}/xrpc/app.bsky.actor.searchActorsTypeahead?${new URLSearchParams({ q: query, limit: '8' })}`;
    const response = await fetcher(url, { cache: 'no-store', credentials: 'omit', signal });
    const data = await response.json().catch(() => null);
    if (!response.ok || !Array.isArray(data?.actors)) throw new Error('Account suggestions are unavailable.');
    return data.actors;
  }

  async function readIdentity(did) {
    const { response, data } = await read(`${APPVIEW}/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(did)}`);
    if (!response.ok || data.did !== did) throw new Error('Bluesky details are unavailable. The impact record can still be read.');
    // The appview shows only a verified handle ("handle.invalid" otherwise).
    if (normaliseHandle(data.handle)) rememberHandle(did, data.handle);
    else forgetHandle(did);
    return {
      did, handle: typeof data.handle === 'string' ? data.handle : '',
      displayName: typeof data.displayName === 'string' ? data.displayName : '',
      description: typeof data.description === 'string' ? data.description : '',
      avatar: typeof data.avatar === 'string' && data.avatar.startsWith('https:') ? httpsUrl(data.avatar, 'Avatar') : null,
    };
  }

  async function readProjectRecord(did, collection, rkey) {
    if (!validRkey(rkey)) throw new InvalidProjectRecord();
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection, rkey });
    const source = pdsRequestUrl(pds, 'getRecord', query);
    const { response, data } = await read(source);
    if ([400, 404].includes(response.status) && data?.error === 'RecordNotFound') return null;
    if (!response.ok) throw new Error('The account server could not load this record.');
    if (data?.uri !== `at://${did}/${collection}/${rkey}` || typeof data.cid !== 'string' || !data.cid) {
      throw new InvalidProjectRecord();
    }
    return { record: data.value, cid: data.cid, source };
  }

  async function listProjectRecords(did, collection) {
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection, limit: '10' });
    const seenCursors = new Set();
    const records = new Map();
    for (let page = 0; page < 100; page++) {
      const { response, data } = await read(pdsRequestUrl(pds, 'listRecords', query));
      if (!response.ok || !Array.isArray(data?.records)) throw new Error('The account server could not list these records.');
      for (const entry of data.records) {
        const ref = recordRef(entry?.uri, collection);
        if (ref?.actor !== did || records.has(ref.key)) continue;
        try {
          const record = validateProjectRecord(collection, entry.value);
          const cid = validCid(entry.cid) ? entry.cid : null;
          records.set(ref.key, { key: ref.key, record, cid });
        } catch (error) {
          if (!(error instanceof InvalidProjectRecord)) throw error;
        }
      }
      if (!data.cursor) return [...records.values()];
      if (typeof data.cursor !== 'string' || seenCursors.has(data.cursor)) break;
      seenCursors.add(data.cursor);
      query.set('cursor', data.cursor);
    }
    throw new Error('The account server did not return a complete list.');
  }

  // A guild's own record (#162): null when the account has none.
  async function readGroup(did) {
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection: GROUP, rkey: GROUP_KEY });
    const source = pdsRequestUrl(pds, 'getRecord', query);
    const { response, data } = await read(source);
    if ([400, 404].includes(response.status) && data?.error === 'RecordNotFound') return { record: null, cid: null, source };
    if (!response.ok) throw new Error('The account server could not load this record.');
    if (data?.uri !== guildRecordUri(did) || !validCid(data.cid)) throw new InvalidGuildRecord('The account server returned a different record.');
    return { record: validateGroupRecord(data.value), cid: data.cid, source };
  }

  // The projects a guild says it supports, up to MAX_SUPPORTS. Records that
  // don't validate are left out.
  async function listSupports(did) {
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection: SUPPORTS, limit: '100' });
    const seenCursors = new Set();
    const records = new Map();
    for (let page = 0; page < MAX_SUPPORTS / 100; page++) {
      const { response, data } = await read(pdsRequestUrl(pds, 'listRecords', query));
      if (!response.ok || !Array.isArray(data?.records)) throw new Error('The account server could not list these records.');
      for (const entry of data.records) {
        const ref = recordRef(entry?.uri, SUPPORTS);
        if (ref?.actor !== did || !isValidTid(ref.key) || records.has(ref.key) || records.size >= MAX_SUPPORTS) continue;
        try {
          records.set(ref.key, { key: ref.key, record: validateSupportsRecord(entry.value), cid: validCid(entry.cid) ? entry.cid : null });
        } catch (error) {
          if (!(error instanceof InvalidGuildRecord)) throw error;
        }
      }
      if (!data.cursor || typeof data.cursor !== 'string' || seenCursors.has(data.cursor)) break;
      seenCursors.add(data.cursor);
      query.set('cursor', data.cursor);
    }
    return [...records.values()];
  }

  async function write(session, action, body) {
    if (!validDid(session?.sub) || body.repo !== session.sub) throw new Error('The signed-in account does not match this profile.');
    let response;
    try {
      response = await postRecord(session, action, JSON.stringify(body));
    } catch {
      throw new ProfileError('The save outcome is unknown. Reload the record before trying again.', { mustReload: true });
    }
    let data;
    try { data = await response.json(); } catch {
      throw new ProfileError('The account server did not confirm the change. Reload the record before trying again.', { mustReload: true });
    }
    if (!response.ok) {
      if (data.error === 'InvalidSwap') throw new ProfileError('This profile changed elsewhere. Reload it before making another change.', { mustReload: true });
      throw new ProfileError('The account server refused the change. Reload the record and check your sign-in permissions.', { mustReload: true });
    }
    return data;
  }

  async function publish(session, record, previousCid) {
    validateRecord(record);
    const data = await write(session, 'putRecord', {
      repo: session.sub, collection: COLLECTION, rkey: RECORD_KEY,
      record, swapRecord: previousCid ?? null,
    });
    if (data.uri !== recordUri(session.sub) || typeof data.cid !== 'string' || !data.cid) {
      throw new ProfileError('The account server did not confirm the expected record. Reload before trying again.', { mustReload: true });
    }
    return data;
  }

  async function unpublish(session, previousCid) {
    if (!previousCid) throw new Error('Load the published record before deleting it.');
    return write(session, 'deleteRecord', {
      repo: session.sub, collection: COLLECTION, rkey: RECORD_KEY, swapRecord: previousCid,
    });
  }

  // Writes one Certified record in the signed-in account: the organisation
  // profile and the public profile at key "self", or a location (#136). The
  // caller builds the record; this checks where it goes and who may write it.
  async function writeCertified(session, action, collection, rkey, fields) {
    const repo = session?.sub;
    if (!validDid(repo) || !CERTIFIED_COLLECTIONS.includes(collection)) throw new CertifiedPermissionError();
    const creating = action === 'createRecord';
    if (collection === 'app.certified.location' ? !(creating && isValidTid(rkey)) : rkey !== 'self') {
      throw new InvalidProjectRecord('This record key is invalid.');
    }
    const deleting = action === 'deleteRecord';
    const record = fields.record;
    if (deleting ? !validCid(fields.swapRecord) : (!record || record.$type !== collection || typeof record.createdAt !== 'string')) {
      throw new InvalidProjectRecord('This record is incomplete.');
    }
    if (!await hasCertifiedScope(session)) throw new CertifiedPermissionError();
    const uncertain = writeUncertain;
    let response;
    try {
      response = await postRecord(session, action, JSON.stringify({ repo, collection, rkey, ...fields }));
    } catch {
      throw uncertain();
    }
    if (!response.ok && (response.status < 400 || response.status >= 500 || response.status === 408)) throw uncertain();
    if (deleting && response.status === 204) return {};
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (data?.error === 'InvalidSwap') {
        throw new ProjectWriteError('This record changed elsewhere. Reload it before making another change.', { code: 'InvalidSwap', mustReload: true });
      }
      if (response.status === 403 && /\berror="insufficient_scope"/.test(response.headers.get('www-authenticate') || '')) throw new CertifiedPermissionError();
      throw new ProjectWriteError('The account server refused the change.');
    }
    if (deleting) return data && typeof data === 'object' ? data : {};
    if (data?.uri !== `at://${repo}/${collection}/${rkey}` || !validCid(data.cid)) throw uncertain();
    return { uri: data.uri, cid: data.cid };
  }

  // guild: a guild's theory of change, under the guild's approval (#178).
  async function writeProject(session, action, collection, rkey, fields, { guild = false } = {}) {
    const repo = session?.sub;
    if (!validDid(repo)) throw new ProjectPermissionError();
    const creating = action === 'createRecord';
    const deleting = action === 'deleteRecord';
    if (!(creating ? isValidTid(rkey) : validRkey(rkey))) {
      throw new InvalidProjectRecord('This record key is invalid.');
    }
    if (!creating && !validCid(fields.swapRecord)) {
      throw new ProjectWriteError('Load the current record before making this change.', { mustReload: true });
    }
    if (!deleting) {
      const { record } = fields;
      validateProjectRecord(collection, record);
      if (!creating && !record.updatedAt) throw new InvalidProjectRecord('An edit needs an updatedAt timestamp.');
      const subject = collection === THEORY && guildSubject(record.project.uri);
      if (guild !== Boolean(subject)) throw new InvalidProjectRecord(guild ? 'The guild address is invalid.' : 'A theory must point to a project in your account.');
      if (subject) {
        if (subject.actor !== repo) throw new InvalidProjectRecord('The guild address is invalid.');
        if (record.view !== 'stated') throw new InvalidProjectRecord(INFERRED_ON_GUILD);
        // The theory names one version of the guild record: it must still be the current one.
        const current = await readGroup(repo);
        if (!current?.record || current.cid !== record.project.cid) {
          throw new ProjectWriteError('This record changed elsewhere. Reload it before making another change.', { code: 'InvalidSwap', mustReload: true });
        }
      } else if (collection === THEORY) {
        const ref = recordRef(record.project.uri, PROJECT);
        if (ref?.actor !== repo) {
          throw new InvalidProjectRecord('A theory must point to a project in your account.');
        }
        // Whether the theory fits depends on the page: read it for either view.
        const source = await readProjectRecord(repo, PROJECT, ref.key);
        if (record.view === 'inferred' && source?.cid !== record.project.cid) {
          throw new ProjectWriteError('The project changed in your account. Reload it before publishing a theory.', { mustReload: true });
        }
        const project = source ? validateProjectRecord(PROJECT, source.record) : null;
        if (record.view === 'inferred' && !project) {
          throw new ProjectWriteError('The project changed in your account. Reload it before publishing a theory.', { mustReload: true });
        }
        if (project?.movedTo) throw new InvalidProjectRecord('This project moved. Publish theories from the account that holds its new record.');
        if (project && !allowsNewTheory(record.view, project)) {
          throw new InvalidProjectRecord(record.view === 'inferred' ? INFERRED_ON_CLAIMED : STATED_ON_UNCLAIMED);
        }
        if (!project && record.view !== 'stated') throw new InvalidProjectRecord(INFERRED_ON_CLAIMED);
      }
      if (collection === FUNDING && recordRef(record.project, PROJECT)?.actor !== repo) {
        throw new InvalidProjectRecord('Funding must point to a project in your account.');
      }
    }
    const permitted = guild ? hasGuildTheoryScope(session) : collection === FUNDING ? hasFundingScope(session)
      : collection === CONTRIBUTION ? hasContributionScope(session) : hasProjectScope(session);
    const permissionError = () => (guild ? guildPermission() : collection === FUNDING ? fundingPermission()
      : collection === CONTRIBUTION ? contributionPermission() : new ProjectPermissionError());
    if (!await permitted) throw permissionError();
    return sendWrite(session, action, { repo, collection, rkey, ...fields }, permissionError);
  }

  // Sends one checked write and reads what the account server says: the new
  // record's address, a refusal, a stale swap, or an outcome it can't confirm.
  async function sendWrite(session, action, body, permissionError) {
    const { repo, collection, rkey } = body;
    const deleting = action === 'deleteRecord';
    let response;
    try {
      response = await postRecord(session, action, JSON.stringify(body));
    } catch {
      throw writeUncertain();
    }
    if (!response.ok && (response.status < 400 || response.status >= 500 || response.status === 408)) throw writeUncertain();
    if (deleting && response.status === 204) return {};
    const data = await response.json().catch(() => null);
    if (!response.ok) {
      if (data?.error === 'InvalidSwap') {
        throw new ProjectWriteError('This record changed elsewhere. Reload it before making another change.',
          { code: 'InvalidSwap', mustReload: true });
      }
      if (response.status === 403 && /\berror="insufficient_scope"/.test(response.headers.get('www-authenticate') || '')) {
        throw permissionError();
      }
      throw new ProjectWriteError('The account server refused the change.');
    }
    if (deleting) {
      if (data && typeof data === 'object' && !Array.isArray(data) && !Object.hasOwn(data, 'error')) return data;
      throw writeUncertain();
    }
    if (data?.uri !== `at://${repo}/${collection}/${rkey}` || !validCid(data.cid)) throw writeUncertain();
    return { uri: data.uri, cid: data.cid };
  }

  // One supports record: null when there is none at that key.
  async function readSupport(did, rkey) {
    if (!isValidTid(rkey)) throw new InvalidGuildRecord('This record key is invalid.');
    const pds = await pdsFor(did);
    const query = new URLSearchParams({ repo: did, collection: SUPPORTS, rkey });
    const { response, data } = await read(pdsRequestUrl(pds, 'getRecord', query));
    if ([400, 404].includes(response.status) && data?.error === 'RecordNotFound') return null;
    if (!response.ok) throw new Error('The account server could not load this record.');
    if (data?.uri !== `at://${did}/${SUPPORTS}/${rkey}` || !validCid(data.cid)) throw new InvalidGuildRecord('The account server returned a different record.');
    return { key: rkey, record: validateSupportsRecord(data.value), cid: data.cid };
  }

  // Writes the guild record (key "self") or one supports record in the
  // signed-in account. Each record is validated first, then read back: a
  // write is done only once the account server holds exactly what was sent.
  async function writeGuild(session, action, collection, rkey, fields) {
    const repo = session?.sub;
    if (!validDid(repo) || ![GROUP, SUPPORTS].includes(collection)) throw guildPermission();
    const group = collection === GROUP;
    const deleting = action === 'deleteRecord';
    if (group ? rkey !== GROUP_KEY : !isValidTid(rkey)) throw new InvalidGuildRecord('This record key is invalid.');
    // A guild record is put with a null swap when there is none yet.
    const editing = deleting || (action === 'putRecord' && (!group || fields.swapRecord !== null));
    if (editing && !validCid(fields.swapRecord)) {
      throw new ProjectWriteError('Load the current record before making this change.', { mustReload: true });
    }
    if (!deleting) {
      (group ? validateGroupRecord : validateSupportsRecord)(fields.record);
      if (editing && !fields.record.updatedAt) throw new InvalidGuildRecord('An edit needs an updatedAt timestamp.');
    }
    if (!await hasGuildScope(session)) throw guildPermission();
    const readBack = () => (group ? readGroup(repo) : readSupport(repo, rkey));
    let result;
    try {
      result = await sendWrite(session, action, { repo, collection, rkey, ...fields }, guildPermission);
    } catch (error) {
      if (!error.uncertain) throw error;
      // A lost reply: the record as the account server now holds it decides.
      const current = await readBack().catch(() => undefined);
      if (deleting && (current === null || current?.record === null)) return {};
      if (!deleting && current?.record && recordsEqual(current.record, fields.record)) return { uri: `at://${repo}/${collection}/${rkey}`, cid: current.cid };
      throw error;
    }
    const current = await readBack().catch(() => undefined);
    const gone = current === null || current?.record === null;
    if (deleting ? !gone : current?.cid !== result.cid) throw writeUncertain();
    return result;
  }

  return {
    resolveDid, readRecord, readIdentity, searchAccounts, publish, unpublish,
    readDidDocument: didDocument, pdsOf: pdsFor,
    listAreas, profilesByArea, projectsByArea, projectsWhere, fundingByFunder, fundingLedger, supportsFor, contributionsFor,
    // Any public record, such as one cited as evidence (#130).
    readRecordAt: readProjectRecord,
    readProject: (did, key) => readProjectRecord(did, PROJECT, key),
    readGroup, listSupports, readSupport,
    putGroup: (session, record, { swapCid = null } = {}) => writeGuild(session, 'putRecord', GROUP, GROUP_KEY, { record, swapRecord: swapCid }),
    deleteGroup: (session, cid) => writeGuild(session, 'deleteRecord', GROUP, GROUP_KEY, { swapRecord: cid }),
    createSupport: (session, record, key) => writeGuild(session, 'createRecord', SUPPORTS, key, { record }),
    putSupport: (session, key, record, cid) => writeGuild(session, 'putRecord', SUPPORTS, key, { record, swapRecord: cid }),
    deleteSupport: (session, key, cid) => writeGuild(session, 'deleteRecord', SUPPORTS, key, { swapRecord: cid }),
    readTheory: (did, key) => readProjectRecord(did, THEORY, key),
    listProjects: (did) => listProjectRecords(did, PROJECT),
    listTheories: (did) => listProjectRecords(did, THEORY),
    createProject: (session, record, key) => writeProject(session, 'createRecord', PROJECT, key, { record }),
    updateProject: (session, key, record, cid) => writeProject(session, 'putRecord', PROJECT, key, { record, swapRecord: cid }),
    createTheory: (session, record, key) => writeProject(session, 'createRecord', THEORY, key, { record }),
    deleteProject: (session, key, cid) => writeProject(session, 'deleteRecord', PROJECT, key, { swapRecord: cid }),
    deleteTheory: (session, key, cid) => writeProject(session, 'deleteRecord', THEORY, key, { swapRecord: cid }),
    createGuildTheory: (session, record, key) => writeProject(session, 'createRecord', THEORY, key, { record }, { guild: true }),
    deleteGuildTheory: (session, key, cid) => writeProject(session, 'deleteRecord', THEORY, key, { swapRecord: cid }, { guild: true }),
    listFunding: (did) => listProjectRecords(did, FUNDING),
    readFunding: (did, key) => readProjectRecord(did, FUNDING, key),
    createFunding: (session, record, key) => writeProject(session, 'createRecord', FUNDING, key, { record }),
    updateFunding: (session, key, record, cid) => writeProject(session, 'putRecord', FUNDING, key, { record, swapRecord: cid }),
    deleteFunding: (session, key, cid) => writeProject(session, 'deleteRecord', FUNDING, key, { swapRecord: cid }),
    listContributions: (did) => listProjectRecords(did, CONTRIBUTION),
    createContribution: (session, record, key) => writeProject(session, 'createRecord', CONTRIBUTION, key, { record }),
    updateContribution: (session, key, record, cid) => writeProject(session, 'putRecord', CONTRIBUTION, key, { record, swapRecord: cid }),
    deleteContribution: (session, key, cid) => writeProject(session, 'deleteRecord', CONTRIBUTION, key, { swapRecord: cid }),
    putCertified: (session, collection, record, cid) => writeCertified(session, 'putRecord', collection, 'self', { record, swapRecord: cid ?? null }),
    createLocation: (session, record, key) => writeCertified(session, 'createRecord', 'app.certified.location', key, { record }),
    deleteCertified: (session, collection, cid) => writeCertified(session, 'deleteRecord', collection, 'self', { swapRecord: cid }),
  };
}
