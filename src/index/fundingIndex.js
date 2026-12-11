import { suppressedDids } from '../rules/moderation.js';
import { PROJECT, recordRef } from '../rules/projects.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const encodeCursor = (offset) => Buffer.from(String(offset)).toString('base64url');

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cursor)) return 0;
  const n = Number(Buffer.from(cursor, 'base64url').toString());
  return Number.isInteger(n) && n > 0 ? n : 0;
}

function clampLimit(value) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return DEFAULT_LIMIT;
  return Math.min(MAX_LIMIT, Math.max(1, n));
}

// A funder is known by its website's host, lowercased and without "www.".
export function funderHost(website) {
  try {
    const url = new URL(website);
    if (url.protocol !== 'https:') return '';
    return url.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

const newestFirst = (a, b) => (b.record.year ?? 0) - (a.record.year ?? 0) ||
  (Date.parse(b.record.createdAt) || 0) - (Date.parse(a.record.createdAt) || 0) ||
  (a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0);

// Holds each account's awarded org.itfti.funding records, keyed by account like
// the project index. Lookups join them to the project index at read time, so an
// entry shows only while its project is listed there: in the same account, not
// moved, not suppressed. As on project pages, an unclaimed page's entries show
// only with an evidence link.
export function createFundingIndex({ store, suppressed = suppressedDids, projectIndex } = {}) {
  const accounts = new Map(); // did -> { did, handle, displayName, entries: [{ key, record, cid }], indexedAt }
  store?.register('funding', accounts);
  const dirty = () => store?.markDirty('funding');
  const touched = new Map();
  let stamp = 0;
  const touch = (did) => touched.set(did, ++stamp);

  // Replaces everything indexed for one account. Only awarded records are kept.
  function upsert({ did, handle, displayName = '', entries }) {
    touch(did);
    const awarded = Array.isArray(entries) ? entries.filter(({ record }) => record?.outcome === 'awarded' && funderHost(record?.funder?.website)) : [];
    if (suppressed.has(did) || !awarded.length) {
      remove(did);
      return false;
    }
    accounts.set(did, {
      did, handle, displayName,
      entries: awarded.map(({ key, record, cid }) => ({ key, record, cid: cid ?? null })),
      indexedAt: new Date().toISOString(),
    });
    dirty();
    return true;
  }

  function remove(did) {
    touch(did);
    const had = accounts.delete(did);
    if (had) dirty();
    return had;
  }

  function* listed() {
    for (const account of accounts.values()) {
      if (suppressed.has(account.did)) continue;
      for (const entry of account.entries) {
        const ref = recordRef(entry.record.project, PROJECT);
        if (ref?.actor !== account.did) continue;
        const project = projectIndex?.get(account.did, ref.key);
        if (!project) continue;
        if (project.record.unclaimed === true && !entry.record.evidence) continue;
        yield { account, entry, project };
      }
    }
  }

  // One funder's awarded entries, newest first, with the funder's name as the
  // newest entry gives it.
  function byFunder(host, { limit, cursor } = {}) {
    const wanted = typeof host === 'string' ? host.trim().toLowerCase().replace(/^www\./, '') : '';
    const max = clampLimit(limit);
    const offset = decodeCursor(cursor);
    const matches = wanted ? [...listed()]
      .filter(({ entry }) => funderHost(entry.record.funder.website) === wanted)
      .map(({ account, entry, project }) => ({
        uri: `at://${account.did}/org.itfti.funding/${entry.key}`,
        did: account.did,
        handle: account.handle,
        record: entry.record,
        project: { uri: project.uri, key: project.key, name: project.record.name, unclaimed: project.record.unclaimed === true },
      }))
      .sort(newestFirst) : [];
    const page = matches.slice(offset, offset + max).map(({ uri, did, handle, record, project }) => ({
      uri, did, handle, project,
      programme: record.programme ?? null,
      year: record.year ?? null,
      kind: record.kind ?? null,
      evidence: record.evidence ?? null,
    }));
    return {
      funder: matches.length ? { host: wanted, name: matches[0].record.funder.name } : null,
      entries: page,
      cursor: offset + max < matches.length ? encodeCursor(offset + max) : null,
    };
  }

  const dids = () => [...accounts.keys()];
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, byFunder, dids, version, seq };
}
