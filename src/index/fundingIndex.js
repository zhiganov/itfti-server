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

  // The funder's name and website as projects give them. Entries from projects
  // that run their own page count first, then the most common value, then the
  // newest. No single record can rename a funder that others name otherwise.
  function consensus(matches, valueOf) {
    const tally = new Map();
    matches.forEach(({ record, project }, index) => {
      const value = valueOf(record);
      if (!value) return;
      const t = tally.get(value) || { value, claimed: 0, count: 0, newest: index };
      t.count += 1;
      if (!project.unclaimed) t.claimed += 1;
      t.newest = Math.min(t.newest, index);
      tally.set(value, t);
    });
    return [...tally.values()].sort((a, b) => b.claimed - a.claimed || b.count - a.count || a.newest - b.newest)[0]?.value ?? '';
  }

  const originOf = (website) => {
    try { return new URL(website).origin; } catch { return ''; }
  };

  const firstLine = (text) => typeof text === 'string' ? (text.split('\n').map((line) => line.trim()).find(Boolean) || '').slice(0, 300) : '';

  // One funder's awarded entries, newest first.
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
        project: {
          uri: project.uri, key: project.key, name: project.record.name, unclaimed: project.record.unclaimed === true,
          summary: firstLine(project.record.summary), status: typeof project.record.status === 'string' ? project.record.status : null,
        },
      }))
      .sort(newestFirst) : [];
    const page = matches.slice(offset, offset + max).map(({ uri, did, handle, record, project }) => ({
      uri, did, handle, project, outcome: record.outcome,
      programme: record.programme ?? null,
      year: record.year ?? null,
      kind: record.kind ?? null,
      evidence: record.evidence ?? null,
    }));
    return {
      funder: matches.length ? {
        host: wanted,
        name: consensus(matches, (record) => record.funder.name?.trim()),
        website: consensus(matches, (record) => originOf(record.funder.website)),
      } : null,
      entries: page,
      cursor: offset + max < matches.length ? encodeCursor(offset + max) : null,
    };
  }

  // Who funds what (itfti-website#220): every awarded entry across the field,
  // filtered by funder host, year or kind. Rows carry the amount only as the
  // project stated it; nothing is estimated or added up. Funder names follow
  // the same consensus as funder pages, so one record can't rename a funder.
  function rows() {
    const matches = [...listed()].map(({ account, entry, project }) => ({ account, entry, project, record: entry.record }));
    const byHost = new Map();
    for (const match of matches) {
      const host = funderHost(match.record.funder.website);
      if (!byHost.has(host)) byHost.set(host, []);
      byHost.get(host).push(match);
    }
    const names = new Map([...byHost].map(([host, group]) => [host, {
      name: consensus(group, (record) => record.funder.name?.trim()) || host,
      website: consensus(group, (record) => originOf(record.funder.website)),
    }]));
    return matches.sort((a, b) => newestFirst(a.entry, b.entry)).map(({ account, entry, project, record }) => {
      const host = funderHost(record.funder.website);
      const amount = record.amount && Number.isInteger(record.amount.value) && /^[A-Z]{3}$/.test(record.amount.currency ?? '')
        ? { value: record.amount.value, currency: record.amount.currency } : null;
      return {
        uri: `at://${account.did}/org.itfti.funding/${entry.key}`,
        did: account.did,
        handle: account.handle,
        funder: { host, ...names.get(host) },
        project: { uri: project.uri, key: project.key, name: project.record.name, unclaimed: project.record.unclaimed === true },
        programme: record.programme ?? null,
        year: record.year ?? null,
        kind: record.kind ?? null,
        amount,
        evidence: record.evidence ?? null,
      };
    });
  }

  function ledger({ funder, year, kind, limit, cursor } = {}) {
    const host = typeof funder === 'string' ? funder.trim().toLowerCase().replace(/^www\./, '') : '';
    const wantedYear = typeof year === 'string' && /^\d{4}$/.test(year) ? Number(year) : null;
    const wantedKind = typeof kind === 'string' && /^[a-z-]{1,32}$/.test(kind) ? kind : '';
    const all = rows();
    const matches = all.filter((row) => (!host || row.funder.host === host)
      && (wantedYear === null || row.year === wantedYear)
      && (!wantedKind || row.kind === wantedKind));
    const max = clampLimit(limit);
    const offset = decodeCursor(cursor);
    // What the filters can offer, across the whole field: funders A to Z, years
    // newest first, kinds A to Z. No counts and no money, so nothing ranks.
    const funders = [...new Map(all.map((row) => [row.funder.host, { host: row.funder.host, name: row.funder.name }])).values()]
      .sort((a, b) => a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }) || a.host.localeCompare(b.host));
    const years = [...new Set(all.map((row) => row.year).filter((value) => value !== null))].sort((a, b) => b - a);
    const kinds = [...new Set(all.map((row) => row.kind).filter(Boolean))].sort();
    return {
      entries: matches.slice(offset, offset + max),
      total: matches.length,
      cursor: offset + max < matches.length ? encodeCursor(offset + max) : null,
      filters: { funders, years, kinds },
    };
  }

  const dids = () => [...accounts.keys()];
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, byFunder, ledger, rows, dids, version, seq };
}
