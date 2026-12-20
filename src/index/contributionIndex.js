import { contributorHidden, suppressedDids } from '../rules/moderation.js';
import { validDid } from '../rules/profile.js';
import { CONTRIBUTION, InvalidProjectRecord, validateProjectRecord } from '../rules/projects.js';
import { projectPageRef } from './supportsIndex.js';

// At most this many records are kept for one account: the most the account
// reader lists (100 pages of 10) before it gives up.
export const MAX_CONTRIBUTIONS = 1000;
// At most this many records are listed for one holder.
export const MAX_HOLDER_CONTRIBUTIONS = 200;

// At most this many people are listed for one page, and the whole answer stays
// under this many bytes: the app refuses a larger one, which would hide every
// honest record behind a few padded ones (itfti-server#103).
export const MAX_PAGE_CONTRIBUTIONS = 50;
export const MAX_RESPONSE_BYTES = 300 * 1024;

// A record's own date, but never later than when the index first saw this
// version of it: a date in the future can't put a record first for good.
const sortKey = ({ record, seenAt }) => {
  const own = record?.updatedAt || record?.createdAt || '';
  return seenAt && own > seenAt ? seenAt : own;
};
const newestFirst = (a, b) => {
  const ka = sortKey(a);
  const kb = sortKey(b);
  if (ka !== kb) return ka < kb ? 1 : -1;
  return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
};

// The fields a holder's list needs, and nothing else. The lexicon lets a
// record carry unknown fields of any size; they are neither kept nor served.
const TEXT_FIELDS = ['role', 'summary', 'kind', 'status', 'periodStart', 'periodEnd', 'createdAt', 'updatedAt'];
function projection(record) {
  const { name, did, uri } = record.project;
  const kept = { $type: CONTRIBUTION, project: { name, ...(did !== undefined && { did }), uri } };
  for (const field of TEXT_FIELDS) if (record[field] !== undefined) kept[field] = record[field];
  return kept;
}

// The project page a contribution record names by DID, as { uri, did, key },
// or null. As partProject in the app (itfti-website app/src/contributions.js),
// but only a DID authority can be matched to the page's holder.
export function contributionPage(record) {
  const uri = record?.project?.uri;
  const page = projectPageRef(uri);
  return page ? { uri, did: page.did, key: page.key } : null;
}

// Valid records that name a project page by DID, one per record key.
function validEntries(entries) {
  const kept = new Map();
  for (const { key, record, cid } of Array.isArray(entries) ? entries : []) {
    if (typeof key !== 'string' || kept.has(key) || kept.size >= MAX_CONTRIBUTIONS) continue;
    try {
      const checked = validateProjectRecord(CONTRIBUTION, record);
      if (contributionPage(checked)) kept.set(key, { key, record: projection(checked), cid: cid ?? null });
    } catch (err) {
      if (!(err instanceof InvalidProjectRecord)) throw err;
    }
  }
  return [...kept.values()];
}

// Holds each account's org.itfti.contribution records that name a project page,
// keyed by account like the supports index, so a re-read replaces or removes
// them all. Lookups go through a map by project page URI and by the page's
// holder, rebuilt after any change (and after the store loads saved accounts).
export function createContributionIndex({ store, projectIndex, suppressed = suppressedDids, isHidden = contributorHidden } = {}) {
  const accounts = new Map(); // did -> { did, handle, displayName, entries: [{ key, record, cid }], indexedAt }
  store?.register('contributions', accounts);
  const dirty = () => store?.markDirty('contributions');
  const touched = new Map();
  let stamp = 0;
  const touch = (did) => touched.set(did, ++stamp);

  let built = null; // { stamp, size, byPage: Map<pageUri, [{ account, entry }]>, byHolder: Map<holderDid, Set<pageUri>> }
  function lookups() {
    if (built && built.stamp === stamp && built.size === accounts.size) return built;
    const byPage = new Map();
    const byHolder = new Map();
    for (const account of accounts.values()) {
      for (const entry of account.entries) {
        const page = contributionPage(entry.record);
        if (!page) continue;
        if (!byPage.has(page.uri)) byPage.set(page.uri, []);
        byPage.get(page.uri).push({ account, entry });
        if (!byHolder.has(page.did)) byHolder.set(page.did, new Set());
        byHolder.get(page.did).add(page.uri);
      }
    }
    built = { stamp, size: accounts.size, byPage, byHolder };
    return built;
  }

  // Replaces everything indexed for one account. No valid records that name a
  // project page means removal.
  function upsert({ did, handle, displayName = '', entries }) {
    touch(did);
    const kept = validEntries(entries);
    if (suppressed.has(did) || !kept.length) {
      remove(did);
      return false;
    }
    // A version seen before keeps the time it was first seen.
    const indexedAt = new Date().toISOString();
    const before = new Map((accounts.get(did)?.entries || []).map((entry) => [`${entry.key} ${entry.cid}`, entry.seenAt]));
    for (const entry of kept) entry.seenAt = before.get(`${entry.key} ${entry.cid}`) || indexedAt;
    accounts.set(did, { did, handle, displayName, entries: kept, indexedAt });
    dirty();
    return true;
  }

  function remove(did) {
    touch(did);
    const had = accounts.delete(did);
    if (had) dirty();
    return had;
  }

  // Records pointing at one project page, from every account, before any of
  // the holder's checks. Empty when `uri` doesn't name a project page.
  function byProject(uri) {
    if (!projectPageRef(uri)) return [];
    return (lookups().byPage.get(uri) || []).map(({ account, entry }) => view(account, entry));
  }

  // People who say they worked on a project page `holder` holds, but whom the
  // page doesn't name: one record per person and page (the newest), newest
  // first, capped. Left out: the holder's own records, pages the project index
  // doesn't list (deleted or moved), suppressed accounts and pages, and anyone
  // ItFtI hides from that page. Null when `holder` isn't a DID.
  function forHolder(holder) {
    if (!validDid(holder)) return null;
    if (suppressed.has(holder)) return { contributions: [] };
    const { byHolder, byPage } = lookups();
    const found = [];
    for (const pageUri of byHolder.get(holder) || []) {
      const { key } = projectPageRef(pageUri);
      const page = projectIndex?.get(holder, key);
      if (!page) continue;
      const named = new Set(Array.isArray(page.record?.contributors) ? page.record.contributors : []);
      const newest = new Map(); // contributor did -> { ...view, seenAt }
      for (const { account, entry } of byPage.get(pageUri) || []) {
        if (account.did === holder || suppressed.has(account.did) || named.has(account.did) || isHidden(pageUri, account.did)) continue;
        const candidate = { ...view(account, entry), seenAt: entry.seenAt || account.indexedAt };
        const current = newest.get(account.did);
        if (!current || newestFirst(candidate, current) < 0) newest.set(account.did, candidate);
      }
      // Each page keeps its newest, so one busy page can't crowd out the rest.
      found.push(...[...newest.values()].sort(newestFirst).slice(0, MAX_PAGE_CONTRIBUTIONS));
    }
    const contributions = [];
    let bytes = 0;
    for (const { seenAt, ...entry } of found.sort(newestFirst).slice(0, MAX_HOLDER_CONTRIBUTIONS)) {
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (bytes > MAX_RESPONSE_BYTES) break;
      contributions.push(entry);
    }
    return { contributions };
  }

  const view = (account, { key, record, cid }) => ({
    did: account.did, handle: account.handle, displayName: account.displayName ?? '',
    // Projected again here, so records saved before the projection existed
    // are served the same way until they are next re-read.
    uri: `at://${account.did}/${CONTRIBUTION}/${key}`, cid, record: projection(record),
  });

  const dids = () => [...accounts.keys()];
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, byProject, forHolder, dids, version, seq };
}
