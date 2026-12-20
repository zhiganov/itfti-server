import { createApi, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { PROJECT, THEORY, handoverAgrees, recordRef, validRkey, validateProjectRecord } from './rules/projects.js';
import { recordsEqual, validDid } from './rules/profile.js';
import { accountName, NO_HANDLE } from './accountNames.js';
import { guardedSession } from './auth/guarded-session.js';
import { projectUrl } from './pageUrls.js';

// The two project fields a draft can't change (src/projects.js `managed`): the
// people a page names (contributors) and the reconstructions by others it shows
// (readings). Each has its own tool and approval, with the app's rules:
// contributors as in app/src/project-form.js makeProjectRecord and the
// contributor picker, readings as in app/src/project-view.js readingView.
export const PROJECT_FIELD_ACTIONS = new Set(['project_contributors', 'project_readings']);

export const MAX_CONTRIBUTORS = 50;
export const MAX_READINGS = 10;
// Each list of inputs, as the tools take it. Readings are checked one by one,
// so their own cap is the record's.
const MAX_INPUT = 300;
// Reconstructions to stop showing, in one call: twice what a page can list.
const MAX_HIDE = 2 * MAX_READINGS;

export const CONTRIBUTORS_NOTICE = 'Anyone can see who a page names. We don’t notify them. Each person can confirm their part from their own account.';
export const readingsNotice = (projectName) => `These show on your page under “Reconstructed by others”, marked “Not confirmed by ${projectName}”. We don’t notify their authors.`;

const NOT_THIS_PAGE = 'That isn’t a reconstruction of this page.';
const OWN_VERSION = 'That’s your own version. Your own versions already belong to the page.';
const UNREADABLE = 'That reconstruction can’t be read. Its author may have removed it.';

const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });

function inputList(value, name) {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string' || !entry.trim() || entry.length > MAX_INPUT)) {
    throw new Error(`${name} must be a list of strings, each up to ${MAX_INPUT} characters.`);
  }
  return value.map((entry) => entry.trim());
}

const sameList = (a, b) => a.length === b.length && a.every((value, index) => recordsEqual(value, b[index]));

export function createProjectFields({ api = createApi(guardFetcher()), now = () => new Date().toISOString() } = {}) {
  // An account as people see it: never a DID alone (accountNames.js).
  async function identity(did, typed = '') {
    try {
      const { handle, displayName } = await api.readIdentity(did);
      return { did, handle: handle || typed, ...(displayName && { displayName }) };
    } catch {
      return { did, handle: typed };
    }
  }

  async function readOwn(did, key, expectedCid) {
    if (!validRkey(key)) throw new Error('Use a valid record key.');
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) {
      throw new Error('Use the project’s current expectedCid from project_list.');
    }
    const found = await api.readProject(did, key);
    if (!found || found.cid !== expectedCid) throw changed();
    const record = validateProjectRecord(PROJECT, found.record);
    if (record.movedTo) throw new Error('This page has already moved.');
    return { key, cid: found.cid, record, uri: uriFor(did, PROJECT, key) };
  }

  // The record with only `list` changed: every other field stays.
  function withField(current, field, list) {
    const record = { ...current.record, updatedAt: now() };
    if (list.length) record[field] = list;
    else delete record[field];
    return validateProjectRecord(PROJECT, record);
  }

  // A handle or DID, as the contributor picker checks it: a handle must resolve
  // both ways, and a typed DID must be an account Bluesky can find.
  async function resolvePerson(input) {
    const typed = input.replace(/^@+/, '');
    if (validDid(typed)) {
      try { await api.readIdentity(typed); } catch { throw new Error(`No account found for ${input}.`); }
      return { did: typed, typed: '' };
    }
    try { return { did: await api.resolveDid(typed), typed: typed.toLowerCase() }; } catch { throw new Error(`No account found for ${input}.`); }
  }

  async function prepareContributors(did, { key, expectedCid, add, remove } = {}) {
    const adds = inputList(add, 'add');
    const removes = inputList(remove, 'remove');
    if (!adds.length && !removes.length) throw new Error('Add or remove at least one contributor.');
    if (adds.length + removes.length > MAX_CONTRIBUTORS) throw new Error(`Name up to ${MAX_CONTRIBUTORS} contributors.`);
    const current = await readOwn(did, key, expectedCid);
    const before = [...(current.record.contributors || [])];
    const typed = new Map();
    let after = [...before];
    // Removals first, so a person both removed and added stays named.
    const removed = [];
    for (const input of [...new Set(removes)]) {
      const bare = input.replace(/^@+/, '');
      // A stored value that isn't a DID (an older record) matches as typed.
      let target = before.includes(bare) ? bare : null;
      if (!target) {
        const person = await resolvePerson(input);
        if (!before.includes(person.did)) {
          const shown = await identity(person.did, person.typed);
          const name = accountName(shown);
          throw new Error(`${name === NO_HANDLE ? input : name} isn’t named on this page.`);
        }
        target = person.did;
        if (person.typed) typed.set(person.did, person.typed);
      }
      if (!removed.includes(target)) removed.push(target);
      after = after.filter((value) => value !== target);
    }
    const added = [];
    for (const input of [...new Set(adds)]) {
      const person = await resolvePerson(input);
      if (person.typed) typed.set(person.did, person.typed);
      if (after.includes(person.did)) continue;
      after.push(person.did);
      // Removed and named again: no change for that person.
      if (!before.includes(person.did)) added.push(person.did);
    }
    const actuallyRemoved = removed.filter((value) => !after.includes(value));
    if (after.length > MAX_CONTRIBUTORS) throw new Error(`Name up to ${MAX_CONTRIBUTORS} contributors.`);
    const unchanged = sameList(before, after);
    const record = unchanged ? current.record : withField(current, 'contributors', after);
    const people = new Map();
    await Promise.all([...new Set([...before, ...after])].map(async (value) => {
      people.set(value, validDid(value) ? await identity(value, typed.get(value)) : { did: value, handle: value });
    }));
    return {
      expectedCid,
      unchanged,
      candidate: {
        kind: 'contributors', projectKey: key, projectUri: current.uri, current: current.record, project: record,
        contributors: {
          added: added.map((value) => people.get(value)),
          removed: actuallyRemoved.map((value) => people.get(value)),
          after: after.map((value) => people.get(value)),
        },
        theories: [], diff: [],
      },
    };
  }

  // A theory's title and author for a preview; null title when it can't be read.
  async function describeReading(reference) {
    const ref = recordRef(reference.uri, THEORY);
    let author = { did: ref?.actor ?? '', handle: '' };
    let title = null;
    try {
      const actor = await api.resolveDid(ref.actor);
      author = await identity(actor);
      const found = await api.readTheory(actor, ref.key);
      if (found) title = validateProjectRecord(THEORY, structuredClone(found.record)).title;
    } catch { /* Shown by its address. */ }
    return { uri: reference.uri, title, author };
  }

  // A reading in DID form, so the same theory by handle or DID matches.
  async function didForm(uri) {
    const ref = recordRef(uri, THEORY);
    if (!ref) return uri;
    if (validDid(ref.actor)) return uri;
    try { return uriFor(await api.resolveDid(ref.actor), THEORY, ref.key); } catch { return uri; }
  }

  // A reconstruction the page may show, as the app's readingView decides: an
  // inferred theory of this page (or the page it started from), by someone else,
  // pinned at its current version.
  async function checkReading(did, uri, pageUris) {
    const ref = recordRef(uri, THEORY);
    if (!ref) throw new Error(NOT_THIS_PAGE);
    let actor, found, record;
    try {
      actor = await api.resolveDid(ref.actor);
      found = await api.readTheory(actor, ref.key);
      if (!found) throw new Error('Not found.');
      record = validateProjectRecord(THEORY, structuredClone(found.record));
    } catch {
      throw new Error(UNREADABLE);
    }
    if (!pageUris.includes(record.project?.uri)) throw new Error(NOT_THIS_PAGE);
    if (actor === did) throw new Error(OWN_VERSION);
    if (record.view !== 'inferred') throw new Error(NOT_THIS_PAGE);
    return { uri: uriFor(actor, THEORY, ref.key), cid: found.cid, title: record.title, author: await identity(actor) };
  }

  // The page this one started from, if its holder marked it moved here.
  async function verifiedOrigin(current) {
    const ref = recordRef(current.record.movedFrom, PROJECT);
    if (!ref) return null;
    try {
      const holder = await api.resolveDid(ref.actor);
      const uri = uriFor(holder, PROJECT, ref.key);
      const old = await api.readProject(holder, ref.key);
      return uri === current.record.movedFrom && handoverAgrees(uri, old?.record, current.uri, current.record) ? uri : null;
    } catch {
      return null;
    }
  }

  async function prepareReadings(did, { key, expectedCid, show, hide } = {}) {
    const shows = inputList(show, 'show');
    const hides = inputList(hide, 'hide');
    if (!shows.length && !hides.length) throw new Error('Show or stop showing at least one reconstruction.');
    if (shows.length > MAX_READINGS) throw new Error(`Show up to ${MAX_READINGS} reconstructions.`);
    if (hides.length > MAX_HIDE) throw new Error(`hide takes up to ${MAX_HIDE} addresses.`);
    const current = await readOwn(did, key, expectedCid);
    // Reconstructions of the page this one started from count too, but only
    // once that page agrees it moved here, as the app checks before showing
    // them (verifiedOrigin in app/src/project-view.js).
    const pageUris = [current.uri, await verifiedOrigin(current)].filter(Boolean);
    const before = (current.record.readings || []).map(({ uri, cid }) => ({ uri, cid }));
    const keys = await Promise.all(before.map(({ uri }) => didForm(uri)));
    let after = before.map((entry, index) => ({ ...entry, key: keys[index] }));
    // Stop showing first, so a reconstruction both hidden and shown stays.
    const hidden = [];
    for (const uri of [...new Set(hides)]) {
      const target = await didForm(uri);
      const match = after.find((entry) => entry.uri === uri || entry.key === target);
      if (!match) continue;
      after = after.filter((entry) => entry !== match);
      hidden.push(match);
    }
    const shown = [];
    for (const uri of [...new Set(shows)]) {
      const target = await didForm(uri);
      if (after.some((entry) => entry.uri === uri || entry.key === target)) continue;
      const restored = hidden.find((entry) => entry.uri === uri || entry.key === target);
      if (restored) {
        // Hidden and shown again: no change for that reconstruction.
        after.push(restored);
        hidden.splice(hidden.indexOf(restored), 1);
        continue;
      }
      const reading = await checkReading(did, uri, pageUris);
      after.push({ uri: reading.uri, cid: reading.cid, key: reading.uri, reading });
      shown.push(reading);
    }
    if (after.length > MAX_READINGS) throw new Error(`Show up to ${MAX_READINGS} reconstructions.`);
    const list = after.map(({ uri, cid }) => ({ uri, cid }));
    const unchanged = sameList(before, list);
    const record = unchanged ? current.record : withField(current, 'readings', list);
    const described = new Map(shown.map((reading) => [reading.uri, { uri: reading.uri, title: reading.title, author: reading.author }]));
    await Promise.all([...before, ...list].filter(({ uri }) => !described.has(uri)).map(async (entry) => {
      described.set(entry.uri, await describeReading(entry));
    }));
    return {
      expectedCid,
      unchanged,
      candidate: {
        kind: 'readings', projectKey: key, projectUri: current.uri, current: current.record, project: record,
        readings: {
          shown: shown.map(({ uri }) => described.get(uri)),
          noLongerShown: hidden.map(({ uri }) => described.get(uri)),
          after: list.map(({ uri }) => described.get(uri)),
          // The versions pinned now; approval checks they haven't changed.
          pinned: shown.map(({ uri, cid }) => ({ uri, cid })),
        },
        theories: [], diff: [],
      },
    };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    const found = await api.readProject(did, candidate.projectKey);
    if (found?.cid !== expectedCid) throw changed();
    if (action === 'project_readings') {
      for (const { uri, cid } of candidate.readings.pinned) {
        const ref = recordRef(uri, THEORY);
        const live = await api.readTheory(ref.actor, ref.key).catch(() => null);
        if (live?.cid !== cid) throw changed();
      }
    }
  }

  async function publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    const written = await api.updateProject(writer, candidate.projectKey, candidate.project, expectedCid);
    const found = await api.readProject(did, candidate.projectKey);
    if (!found || found.cid !== written.cid || !recordsEqual(found.record, candidate.project)) {
      throw new ProjectWriteError('The saved record could not be verified. Check your project before preparing another change.', { uncertain: true });
    }
    return {
      status: 'approved', uris: [written.uri], publicUrl: projectUrl(did, candidate.projectKey),
      message: action === 'project_contributors' ? 'Contributors saved. We don’t notify them.' : 'Saved. The page shows the reconstructions you chose.',
    };
  }

  return { prepareContributors, prepareReadings, assertCurrent, publish };
}
