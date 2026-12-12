import { createApi, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import {
  FUNDING, PROJECT, THEORY, fundingForProject, handoverAgrees, recordRef, validRkey, validateProjectRecord,
} from './rules/projects.js';
import { recordsEqual } from './rules/profile.js';
import { guardedSession } from './auth/guarded-session.js';

// Handing a project page to another account, as in the app: the holder offers
// the page (offeredTo), the new owner starts a page from it (movedFrom, through
// project_publish), and the holder marks the old page moved (movedTo).
export const HANDOVER_ACTIONS = new Set(['project_offer', 'project_move']);

const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const appProjectUrl = (did, key) => `https://app.itfti.org/project/${encodeURIComponent(did)}/${encodeURIComponent(key)}`;
export const startUrl = (uri) => `https://app.itfti.org/projects/edit/new?from=${encodeURIComponent(uri)}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });

export function createHandover({ api = createApi(guardFetcher()), now = () => new Date().toISOString() } = {}) {
  async function identity(did) {
    try {
      const { handle, displayName } = await api.readIdentity(did);
      return { did, handle, ...(displayName && { displayName }) };
    } catch {
      return { did, handle: did };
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

  // The page the offered account started from this one, if any.
  async function startedPage(projectUri, project, to) {
    const theirs = await api.listProjects(to).catch(() => []);
    const found = theirs.find(({ key, record }) =>
      handoverAgrees(projectUri, project, uriFor(to, PROJECT, key), record, { confirmed: false }));
    return found ? { uri: uriFor(to, PROJECT, found.key), name: found.record.name } : null;
  }

  // Offer a page to `account` (a handle or DID), or withdraw the offer with null.
  async function prepareOffer(did, { key, expectedCid, account }) {
    const current = await readOwn(did, key, expectedCid);
    let to = null;
    if (account !== null) {
      if (typeof account !== 'string' || !account.trim() || account.length > 300) {
        throw new Error('account must be a Bluesky handle or DID, or null to withdraw the offer.');
      }
      try { to = await api.resolveDid(account.trim().replace(/^@/, '')); } catch { throw new Error(`No account found for ${account}.`); }
      if (to === did) throw new Error('That’s your own account. Name the account you want to give this page to.');
    } else if (!current.record.offeredTo) {
      throw new Error('This page has no offer to withdraw.');
    }
    const record = { ...current.record, updatedAt: now() };
    if (to) record.offeredTo = to;
    else delete record.offeredTo;
    validateProjectRecord(PROJECT, record);
    const previous = current.record.offeredTo;
    const [offeredTo, withdrawnFrom, started] = await Promise.all([
      to && identity(to),
      !to && identity(previous),
      !to && startedPage(current.uri, current.record, previous),
    ]);
    return {
      expectedCid,
      candidate: {
        kind: 'handover', projectKey: key, projectUri: current.uri, current: current.record, project: record,
        offeredTo: offeredTo || null, withdrawnFrom: withdrawnFrom || null, startedPage: started || null,
        startUrl: to ? startUrl(current.uri) : null, theories: [], diff: [],
      },
    };
  }

  // Mark a page moved to the page the offered account started from it.
  async function prepareMove(did, { key, expectedCid, newProjectUri, removeLeftBehind = false }) {
    if (typeof removeLeftBehind !== 'boolean') throw new Error('removeLeftBehind must be a boolean.');
    const current = await readOwn(did, key, expectedCid);
    const to = current.record.offeredTo;
    if (!to) throw new Error('Offer this page first with project_offer. A page moves only to the account it was offered to.');
    const ref = recordRef(newProjectUri, PROJECT);
    if (!ref) throw new Error('newProjectUri must be an at:// URI for one org.itfti.project record.');
    const actor = await api.resolveDid(ref.actor).catch(() => null);
    if (actor !== to) throw new Error('The new page must be in the account this page is offered to.');
    const newUri = uriFor(to, PROJECT, ref.key);
    const next = await api.readProject(to, ref.key);
    if (!next || !handoverAgrees(current.uri, current.record, newUri, validateProjectRecord(PROJECT, next.record), { confirmed: false })) {
      throw new Error('That page doesn’t start from this one. Its movedFrom must be this page’s address.');
    }
    const record = { ...current.record, movedTo: newUri, updatedAt: now() };
    delete record.offeredTo;
    validateProjectRecord(PROJECT, record);
    let leftBehind = { theories: [], funding: [] };
    if (removeLeftBehind) {
      // Theories the new page keeps as a reading are never removed.
      const kept = new Set((next.record.readings || []).map(({ uri }) => uri));
      const [theories, funding] = await Promise.all([api.listTheories(did), api.listFunding(did)]);
      leftBehind = {
        theories: theories
          // Every version of the page, shown or not, except readings the new page keeps.
          .filter(({ key: theoryKey, record: theory }) => theory.project.uri === current.uri && !kept.has(uriFor(did, THEORY, theoryKey)))
          .map(({ key: theoryKey, cid, record: theory }) => ({ key: theoryKey, cid, uri: uriFor(did, THEORY, theoryKey), title: theory.title })),
        funding: fundingForProject(funding, current.uri)
          .map(({ key: entryKey, cid, record: entry }) => ({ key: entryKey, cid, uri: uriFor(did, FUNDING, entryKey), title: entry.funder.name })),
      };
      if ([...leftBehind.theories, ...leftBehind.funding].some((entry) => !entry.cid)) {
        throw new Error('The records left behind could not be verified.');
      }
    }
    return {
      expectedCid,
      candidate: {
        kind: 'handover', projectKey: key, projectUri: current.uri, current: current.record, project: record,
        newPage: { uri: newUri, key: ref.key, name: next.record.name }, newOwner: await identity(to),
        removeLeftBehind, leftBehind, theories: [], diff: [],
      },
    };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    const found = await api.readProject(did, candidate.projectKey);
    if (found?.cid !== expectedCid) throw changed();
    if (action === 'project_move') {
      const { newPage } = candidate;
      const next = await api.readProject(recordRef(newPage.uri, PROJECT).actor, newPage.key);
      if (!next || !handoverAgrees(candidate.projectUri, found.record, newPage.uri, next.record, { confirmed: false })) throw changed();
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
    const uris = [written.uri];
    if (action === 'project_offer') {
      return candidate.startUrl
        ? { status: 'approved', uris, publicUrl: appProjectUrl(did, candidate.projectKey), startUrl: candidate.startUrl,
          message: 'The page is offered. We don’t notify them, so send them the start link.' }
        : { status: 'approved', uris, publicUrl: appProjectUrl(did, candidate.projectKey), message: 'The offer is withdrawn.' };
    }
    const failed = [];
    for (const [entries, read, remove] of [
      [candidate.leftBehind.theories, api.readTheory, api.deleteTheory],
      [candidate.leftBehind.funding, api.readFunding, api.deleteFunding],
    ]) {
      for (const entry of entries) {
        try {
          const live = await read(did, entry.key);
          if (live?.cid !== entry.cid) throw changed();
          if (!canWrite()) throw new Error('This confirmation ended before the write.');
          await remove(writer, entry.key, entry.cid);
          if (await read(did, entry.key)) throw new Error('The record is still present.');
          uris.push(entry.uri);
        } catch {
          failed.push(entry.uri);
        }
      }
    }
    const publicUrl = appProjectUrl(candidate.newOwner.did, candidate.newPage.key);
    return failed.length
      ? { status: 'partial', uris, publicUrl, message: `The page moved. ${failed.length} of the records left behind could not be removed. Remove them with theory_unpublish or funding_unpublish.` }
      : { status: 'approved', uris, publicUrl, message: 'The page moved. Its address now links to the new page.' };
  }

  return { prepareOffer, prepareMove, assertCurrent, publish };
}
