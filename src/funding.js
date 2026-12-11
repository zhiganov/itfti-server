import { createApi, newProjectKey, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { FUNDING, PROJECT, fundingForProject, recordRef, sortFunding, validRkey, validateProjectRecord } from './rules/projects.js';
import { recordsEqual } from './rules/profile.js';
import { diffRecords } from './confirm/diff.js';
import { guardedSession } from './auth/guarded-session.js';

const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });
const appProjectUrl = (did, key) => `https://app.itfti.org/project/${encodeURIComponent(did)}/${encodeURIComponent(key)}`;
// The fields an agent may set. The project, dates and funder file are managed here.
const entryFields = ['funder', 'outcome', 'programme', 'year', 'kind', 'amount', 'evidence'];

export const FUNDING_ACTIONS = new Set(['funding_publish', 'funding_unpublish']);

// Builds one funding record for a project held by `did`. The same rules as the
// app: a page for a project the account doesn't run needs public evidence.
export function fundingRecord(entry, projectUri, project, { previous = null, now } = {}) {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) throw new Error('entry must be an object.');
  for (const key of Object.keys(entry)) {
    if (!entryFields.includes(key)) throw new Error(`entry: field ${JSON.stringify(key)} is not allowed.`);
  }
  const record = {
    ...structuredClone(entry),
    $type: FUNDING,
    project: projectUri,
    createdAt: previous?.createdAt ?? now,
    ...(previous && { updatedAt: now }),
  };
  if (previous?.funder?.funderFile && record.funder && !record.funder.funderFile) {
    record.funder = { ...record.funder, funderFile: previous.funder.funderFile };
  }
  validateProjectRecord(FUNDING, record);
  if (project.unclaimed === true && !record.evidence) {
    throw new Error('This project is unclaimed: you don’t run it. Funding for it needs an evidence link.');
  }
  return record;
}

export function createFunding({ api = createApi(guardFetcher()), now = () => new Date().toISOString(), newKey = newProjectKey } = {}) {
  async function readProject(did, projectUri) {
    const ref = recordRef(projectUri, PROJECT);
    if (ref?.actor !== did) throw new Error('projectUri must be a project in the signed-in account.');
    const found = await api.readProject(did, ref.key);
    if (!found) throw new Error('No project at that address in your account.');
    const record = validateProjectRecord(PROJECT, found.record);
    if (record.movedTo) throw new Error('This project moved. Add funding to the project that replaced it.');
    return { key: ref.key, cid: found.cid, record };
  }

  async function readEntry(did, key) {
    if (!validRkey(key)) throw new Error('Use a valid record key.');
    const found = await api.readFunding(did, key);
    if (found) validateProjectRecord(FUNDING, found.record);
    return found;
  }

  async function list(did, projectUri) {
    const entries = await api.listFunding(did);
    const chosen = projectUri ? fundingForProject(entries, projectUri) : entries;
    return {
      funding: sortFunding(chosen).map(({ key, cid, record }) => ({ key, uri: uriFor(did, FUNDING, key), cid, record })),
    };
  }

  // A new entry, or an edit of `key` at `expectedCid`.
  async function preparePublish(did, { projectUri, entry, key, expectedCid }) {
    const project = await readProject(did, projectUri);
    let current = null;
    if (key !== undefined) {
      if (typeof expectedCid !== 'string' || !expectedCid) throw new Error('An edit needs the entry’s current expectedCid.');
      current = await readEntry(did, key);
      if (!current || current.cid !== expectedCid) throw changed();
      if (current.record.project !== projectUri) throw new Error('That funding entry belongs to a different project.');
    }
    const record = fundingRecord(entry, projectUri, project.record, { previous: current?.record ?? null, now: now() });
    return {
      expectedCid: current?.cid ?? null,
      candidate: {
        kind: 'funding', projectUri, projectKey: project.key, projectCid: project.cid, project: project.record,
        fundingKey: key ?? newKey(), funding: record, current: current?.record ?? null,
        diff: diffRecords(current?.record ?? null, record),
      },
    };
  }

  async function prepareRemoval(did, key, expectedCid) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('Use the entry’s current expectedCid.');
    const current = await readEntry(did, key);
    if (!current || current.cid !== expectedCid) throw changed();
    const ref = recordRef(current.record.project, PROJECT);
    const project = ref?.actor === did ? await api.readProject(did, ref.key).catch(() => null) : null;
    return {
      expectedCid,
      candidate: {
        kind: 'funding', projectUri: current.record.project, projectKey: ref?.key ?? null,
        project: project?.record ?? null, fundingKey: key, funding: null, current: current.record, diff: [],
      },
    };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    const found = await readEntry(did, candidate.fundingKey);
    if ((found?.cid ?? null) !== expectedCid) throw changed();
    if (action === 'funding_publish') {
      const project = await readProject(did, candidate.projectUri);
      if (project.record.unclaimed === true && !candidate.funding.evidence) throw changed();
    }
  }

  async function verify(did, key, record, written) {
    const found = await readEntry(did, key);
    if (!found || found.cid !== written.cid || !recordsEqual(found.record, record)) {
      throw new ProjectWriteError('The saved funding entry could not be verified. Check it before preparing another change.', { uncertain: true });
    }
    return written;
  }

  async function publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    const written = expectedCid
      ? await api.updateFunding(writer, candidate.fundingKey, candidate.funding, expectedCid)
      : await api.createFunding(writer, candidate.funding, candidate.fundingKey);
    const saved = await verify(did, candidate.fundingKey, candidate.funding, written);
    return { status: 'approved', uris: [saved.uri], publicUrl: appProjectUrl(did, candidate.projectKey) };
  }

  async function remove(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    await api.deleteFunding(writer, candidate.fundingKey, expectedCid);
    if (await readEntry(did, candidate.fundingKey)) throw new Error('The removed funding entry is still present. Check it before trying again.');
    return {
      status: 'approved', uris: [uriFor(did, FUNDING, candidate.fundingKey)],
      publicUrl: candidate.projectKey ? appProjectUrl(did, candidate.projectKey) : undefined,
    };
  }

  // Writes a draft's funding entries after its project, one record each.
  async function publishDraftEntries(session, entries, projectUri, project, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    const uris = [];
    for (const entry of entries) {
      if (!canWrite()) throw new Error('This confirmation ended before the write.');
      const record = fundingRecord(entry, projectUri, project, { now: now() });
      const key = newKey();
      const written = await api.createFunding(writer, record, key);
      await verify(did, key, record, written);
      uris.push(written.uri);
    }
    return uris;
  }

  return { list, preparePublish, prepareRemoval, assertCurrent, publish, remove, publishDraftEntries };
}

const outcomeLabels = { awarded: 'Awarded', rejected: 'Not funded', pending: 'Waiting for a decision', withdrawn: 'Withdrawn' };

function amountText({ value, currency }) {
  try {
    return new Intl.NumberFormat('en', { style: 'currency', currency, maximumFractionDigits: 0 }).format(value);
  } catch {
    return `${value.toLocaleString('en')} ${currency}`;
  }
}

// The entry as the project page shows it, in words: the funder and details,
// the outcome, and the evidence link. On an unclaimed page the attribution
// sentence comes first, as the page says it.
export function fundingText(record, { unclaimed = false, holder = '', projectName = '' } = {}) {
  const details = [record.programme, record.year, record.kind?.replaceAll('-', ' '), record.amount && amountText(record.amount)]
    .filter((part) => part !== undefined && part !== '');
  return {
    line: [record.funder.name, ...details].join(' · '),
    outcome: outcomeLabels[record.outcome] ?? record.outcome,
    evidence: record.evidence ?? null,
    attribution: unclaimed
      ? `${holder || 'The account that made this page'} says ${projectName || 'this project'} received or applied for this funding. ${projectName || 'The project'} hasn’t confirmed it. Each entry links to its evidence.`
      : 'Stated by the project.',
  };
}
