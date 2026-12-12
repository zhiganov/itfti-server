import { createApi, newProjectKey, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { CONTRIBUTION, PROJECT, recordRef, validRkey, validateProjectRecord } from './rules/projects.js';
import { contributorHidden, suppressedDids } from './rules/moderation.js';
import { recordsEqual } from './rules/profile.js';
import { diffRecords } from './confirm/diff.js';
import { guardedSession } from './auth/guarded-session.js';

// A person's own account of their part in a project (org.itfti.contribution),
// written through the MCP with the same rules and words as the app's "Your
// part" page (itfti-website app/src/contribution-editor.js). That file and
// app/src/contributions.js draw the page, so they aren't vendored: the rules
// they hold are repeated here and kept in step by hand.
export const CONTRIBUTION_ACTIONS = new Set(['contribution_publish', 'contribution_unpublish']);
export const KINDS = ['code', 'docs', 'maintenance', 'coordination', 'facilitation', 'care', 'research', 'design', 'other'];
export const STATUSES = { ongoing: 'Still doing it', done: 'Done', historical: 'Some time ago' };

const ROLE_LIMIT = 120;
const SUMMARY_LIMIT = 500;
const partFields = ['role', 'kind', 'status', 'summary', 'periodStart', 'periodEnd'];
const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });
const graphemes = (text) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
const appProjectUrl = (did, key) => `https://app.itfti.org/project/${encodeURIComponent(did)}/${encodeURIComponent(key)}`;
export const appProfileUrl = (did) => `https://app.itfti.org/profile/${encodeURIComponent(did)}`;

// Where a part for this project page shows, for the account that wrote it:
// 'hidden' (ItFtI doesn't show them there), 'moved', 'confirmed' (the page
// names them) or 'other' (on their profile only). As partPlacement in the app.
export function partPlacement(project, did) {
  if (suppressedDids.has(project.did) || contributorHidden(project.uri, did)) return 'hidden';
  if (project.record?.movedTo) return 'moved';
  if (project.did !== did && Array.isArray(project.record?.contributors) && project.record.contributors.includes(did)) return 'confirmed';
  return 'other';
}

const months = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const month = (value) => {
  const time = Date.parse(value || '');
  return Number.isNaN(time) ? '' : months.format(new Date(time));
};

// "Code · Done · March 2025 to June 2025", from what the record holds.
export function partDetails(record) {
  const from = month(record.periodStart);
  const until = month(record.periodEnd);
  const period = from && until ? `${from} to ${until}` : from ? `From ${from}` : until ? `Until ${until}` : '';
  return [record.kind && record.kind[0].toUpperCase() + record.kind.slice(1), STATUSES[record.status] || '', period].filter(Boolean).join(' · ');
}

// The part in words, as the profile and project page show it. Only a page that
// names the person shows it as confirmed.
export function partText(record, { named, projectName }) {
  const name = projectName || 'This project';
  return {
    line: named ? `Confirmed: ${record.role}` : record.role,
    details: partDetails(record),
    source: named ? null : `Described by them. ${name} doesn’t list them as a contributor.`,
    shownWhere: named
      ? `${name} names you, so your part shows as confirmed on your profile and its page.`
      : `${name} doesn’t list you as a contributor, so your part shows under Other contributions on your profile.`,
  };
}

// A month ("2025-03") as the app saves it, or a full date-time as given.
const periodValue = (value, label) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new Error(`${label} must be a month such as 2025-03.`);
  return /^\d{4}-(0[1-9]|1[0-2])$/.test(value) ? `${value}-01T00:00:00.000Z` : value;
};

// One contribution record for a project page. A change keeps every field the
// tools don't set, such as links or sharedWith, as the app's form does.
export function makePart(part, project, previous = null, now = new Date().toISOString()) {
  if (part === null || typeof part !== 'object' || Array.isArray(part)) throw new Error('part must be an object.');
  for (const key of Object.keys(part)) {
    if (!partFields.includes(key)) throw new Error(`part: field ${JSON.stringify(key)} is not allowed.`);
  }
  const role = typeof part.role === 'string' ? part.role.trim() : '';
  if (!role) throw new Error('Say what you did.');
  if (graphemes(role) > ROLE_LIMIT) throw new Error('Keep what you did to 120 characters.');
  const summary = typeof part.summary === 'string' ? part.summary.trim() : '';
  if (part.summary !== undefined && typeof part.summary !== 'string') throw new Error('summary must be text.');
  if (graphemes(summary) > SUMMARY_LIMIT) throw new Error('Keep more detail to 500 characters.');
  // The app offers these lists. A value the record already holds can stay.
  if (!KINDS.includes(part.kind) && part.kind !== previous?.kind) throw new Error(`kind must be one of ${KINDS.join(', ')}.`);
  if (!Object.hasOwn(STATUSES, part.status) && part.status !== previous?.status) throw new Error(`status must be one of ${Object.keys(STATUSES).join(', ')}.`);
  const periodStart = periodValue(part.periodStart, 'periodStart');
  const periodEnd = periodValue(part.periodEnd, 'periodEnd');
  const record = {
    ...structuredClone(previous ?? {}),
    $type: CONTRIBUTION,
    project: { ...previous?.project, name: project.name.slice(0, 120), uri: project.uri },
    role,
    kind: part.kind,
    status: part.status,
    createdAt: previous?.createdAt ?? now,
  };
  if (previous) record.updatedAt = now;
  for (const [name, value] of [['summary', summary], ['periodStart', periodStart], ['periodEnd', periodEnd]]) {
    if (value) record[name] = value;
    else delete record[name];
  }
  return validateProjectRecord(CONTRIBUTION, record);
}

export function createContributions({ api = createApi(guardFetcher()), now = () => new Date().toISOString(), newKey = newProjectKey } = {}) {
  // The project page a part is for, in any account, with where the part would show.
  async function readProject(did, projectUri) {
    const ref = recordRef(projectUri, PROJECT);
    if (!ref) throw new Error('projectUri must be the at:// address of a project page.');
    const holder = ref.actor.startsWith('did:') ? ref.actor : await api.resolveDid(ref.actor);
    const found = await api.readProject(holder, ref.key);
    if (!found) throw new Error('No published project at this address.');
    const record = validateProjectRecord(PROJECT, found.record);
    const uri = uriFor(holder, PROJECT, ref.key);
    return { did: holder, key: ref.key, uri, record, placement: partPlacement({ did: holder, uri, record }, did) };
  }

  const usable = (project) => {
    if (project.placement === 'hidden') throw new Error(`ItFtI doesn’t show you on ${project.record.name}, so there’s nothing to confirm here.`);
    if (project.placement === 'moved') {
      throw new Error(`${project.record.name} moved to a new page. Confirm your part on its new page: ${project.record.movedTo}`);
    }
    return project;
  };

  async function parts(did) {
    const entries = await api.listContributions(did);
    for (const { record } of entries) validateProjectRecord(CONTRIBUTION, record);
    return entries;
  }

  async function readPart(did, key) {
    if (!validRkey(key)) throw new Error('Use a valid record key.');
    return (await parts(did)).find((entry) => entry.key === key) ?? null;
  }

  async function list(did, projectUri) {
    const entries = await parts(did);
    const chosen = projectUri ? entries.filter(({ record }) => record.project?.uri === projectUri) : entries;
    return { contributions: chosen.map(({ key, cid, record }) => ({ key, uri: uriFor(did, CONTRIBUTION, key), cid, record })) };
  }

  const candidateFor = (project, key, record, current) => ({
    kind: 'contribution', projectUri: project.uri, projectKey: project.key, projectDid: project.did,
    project: { name: project.record.name, unclaimed: project.record.unclaimed === true },
    named: project.placement === 'confirmed',
    contributionKey: key, contribution: record, current,
    diff: record ? diffRecords(current, record) : [],
  });

  // A new part, or a change to `key` at `expectedCid`. One part per project page.
  async function preparePublish(did, { projectUri, part, key, expectedCid }) {
    const project = usable(await readProject(did, projectUri));
    const entries = await parts(did);
    let current = null;
    if (key !== undefined) {
      if (typeof expectedCid !== 'string' || !expectedCid) throw new Error('A change needs the part’s current expectedCid.');
      if (!validRkey(key)) throw new Error('Use a valid record key.');
      current = entries.find((entry) => entry.key === key) ?? null;
      if (!current || current.cid !== expectedCid) throw changed();
      if (current.record.project?.uri !== project.uri) throw new Error('That part is for a different project.');
    } else {
      const existing = entries.find(({ record }) => record.project?.uri === project.uri);
      if (existing) {
        throw new Error(`You already published your part in ${project.record.name}. To change it, pass its key and expectedCid from contribution_list.`);
      }
    }
    const record = makePart(part, { name: project.record.name, uri: project.uri }, current?.record ?? null, now());
    return { expectedCid: current?.cid ?? null, candidate: candidateFor(project, key ?? newKey(), record, current?.record ?? null) };
  }

  async function prepareRemoval(did, key, expectedCid) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('Use the part’s current expectedCid.');
    const current = await readPart(did, key);
    if (!current || current.cid !== expectedCid) throw changed();
    // The page may be gone. The part can still be removed.
    const project = await readProject(did, current.record.project?.uri).catch(() => null);
    const candidate = project
      ? candidateFor(project, key, null, current.record)
      : {
        kind: 'contribution', projectUri: current.record.project?.uri ?? null, projectKey: null, projectDid: null,
        project: { name: current.record.project?.name ?? 'A project', unclaimed: false },
        named: false, contributionKey: key, contribution: null, current: current.record, diff: [],
      };
    return { expectedCid, candidate };
  }

  // The labels stay honest: if the page stopped or started naming the person
  // since the preview, it is prepared again.
  async function assertCurrent(did, action, candidate, expectedCid) {
    const found = await readPart(did, candidate.contributionKey);
    if ((found?.cid ?? null) !== expectedCid) throw changed();
    if (action === 'contribution_publish') {
      const project = await readProject(did, candidate.projectUri);
      if (project.placement === 'hidden' || project.placement === 'moved' || (project.placement === 'confirmed') !== candidate.named) throw changed();
    }
  }

  const publicUrl = (did, candidate) => candidate.named && candidate.projectDid
    ? appProjectUrl(candidate.projectDid, candidate.projectKey) : appProfileUrl(did);

  async function publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    const written = expectedCid
      ? await api.updateContribution(writer, candidate.contributionKey, candidate.contribution, expectedCid)
      : await api.createContribution(writer, candidate.contribution, candidate.contributionKey);
    const found = await readPart(did, candidate.contributionKey);
    if (!found || found.cid !== written.cid || !recordsEqual(found.record, candidate.contribution)) {
      throw new ProjectWriteError('Your saved part could not be verified. Check it before preparing another change.', { uncertain: true });
    }
    return { status: 'approved', uris: [written.uri], publicUrl: publicUrl(did, candidate) };
  }

  async function remove(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    await api.deleteContribution(writer, candidate.contributionKey, expectedCid);
    if (await readPart(did, candidate.contributionKey)) throw new Error('Your removed part is still present. Check it before trying again.');
    return { status: 'approved', uris: [uriFor(did, CONTRIBUTION, candidate.contributionKey)], publicUrl: appProfileUrl(did) };
  }

  return { list, preparePublish, prepareRemoval, assertCurrent, publish, remove };
}
