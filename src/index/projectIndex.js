import { suppressedDids } from '../rules/moderation.js';
import { normaliseArea } from '../rules/profile.js';
import { PROJECT } from '../rules/projects.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

const recordAreas = (record) => new Set(
  (Array.isArray(record?.areas) ? record.areas : [])
    .filter((area) => typeof area === 'string')
    .map(normaliseArea)
    .filter(Boolean),
);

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

const sortKey = (p) => p.record?.updatedAt || p.record?.createdAt || '';
export const projectUri = (did, key) => `at://${did}/${PROJECT}/${key}`;
const DID_PATTERN = /^did:[a-z]+:[A-Za-z0-9._:%-]{1,2048}$/;
const PROJECT_URI_PATTERN = /^at:\/\/did:[a-z]+:[A-Za-z0-9._:%-]+\/org\.itfti\.project\/[A-Za-z0-9._~:-]{1,512}$/;
// Filters on public fields that say who needs to act: pages offered to an
// account, pages started from a page, and projects that name an account.
// A value that isn't a DID or a project URI matches nothing.
const exactFilter = (value, pattern) => (typeof value === 'string' && value ? (pattern.test(value) ? value : null) : undefined);
const publicView = (account, { key, record, cid }) => ({
  uri: projectUri(account.did, key), did: account.did, key,
  handle: account.handle, displayName: account.displayName ?? '', record, cid,
});

// Holds the public index of org.itfti.project records, per account. An account
// is indexed for its projects alone: it needs no ItFtI profile. A DID in
// `suppressed` is never stored, found or served, and moved projects are kept
// but never listed, so the record that replaced them is the one people find.
export function createProjectIndex({ store, suppressed = suppressedDids } = {}) {
  const accounts = new Map(); // did -> { did, handle, displayName, projects: [{ key, record, cid }], indexedAt }
  store?.register('projects', accounts);
  const dirty = () => store?.markDirty('projects');
  const touched = new Map(); // did -> stamp, as in the profile index
  let stamp = 0;
  const touch = (did) => touched.set(did, ++stamp);

  // Replaces everything indexed for one account. No projects means removal.
  function upsert({ did, handle, displayName = '', projects }) {
    touch(did);
    if (suppressed.has(did) || !Array.isArray(projects) || !projects.length) {
      remove(did);
      return false;
    }
    accounts.set(did, {
      did, handle, displayName,
      projects: projects.map(({ key, record, cid }) => ({ key, record, cid: cid ?? null })),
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
      for (const project of account.projects) {
        if (!project.record?.movedTo) yield { account, project };
      }
    }
  }

  function get(did, key) {
    if (suppressed.has(did)) return null;
    const project = accounts.get(did)?.projects.find((p) => p.key === key);
    return project && !project.record?.movedTo ? publicView(accounts.get(did), project) : null;
  }

  function search({ q, area, limit, cursor, offeredTo, movedFrom, contributor, readingsBy } = {}) {
    const filters = {
      offeredTo: exactFilter(offeredTo, DID_PATTERN),
      movedFrom: exactFilter(movedFrom, PROJECT_URI_PATTERN),
      contributor: exactFilter(contributor, DID_PATTERN),
      // Projects that list a theory of change this account reconstructed.
      readingsBy: exactFilter(readingsBy, DID_PATTERN),
    };
    if (Object.values(filters).includes(null)) return { projects: [], cursor: null };
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    const areaNeedle = typeof area === 'string' ? normaliseArea(area) : '';
    const areaText = typeof q === 'string' ? normaliseArea(q) : '';
    const max = clampLimit(limit);
    const offset = decodeCursor(cursor);
    const matches = [...listed()].filter(({ account, project }) => {
      const { record } = project;
      if (filters.offeredTo && record?.offeredTo !== filters.offeredTo) return false;
      if (filters.movedFrom && record?.movedFrom !== filters.movedFrom) return false;
      if (filters.contributor && !(Array.isArray(record?.contributors) && record.contributors.includes(filters.contributor))) return false;
      if (filters.readingsBy && !(Array.isArray(record?.readings)
        && record.readings.some((ref) => typeof ref?.uri === 'string' && ref.uri.startsWith(`at://${filters.readingsBy}/org.itfti.theoryOfChange/`)))) return false;
      const areas = recordAreas(project.record);
      if (areaNeedle && !areas.has(areaNeedle)) return false;
      if (!needle) return true;
      const haystack = [project.record?.name, project.record?.summary, account.handle, account.displayName];
      return haystack.some((s) => typeof s === 'string' && s.toLowerCase().includes(needle))
        || [...areas].some((tag) => tag.includes(areaText));
    }).map(({ account, project }) => publicView(account, project));
    matches.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      if (ka !== kb) return ka < kb ? 1 : -1;
      return a.uri < b.uri ? -1 : a.uri > b.uri ? 1 : 0;
    });
    const page = matches.slice(offset, offset + max);
    const next = offset + max < matches.length ? encodeCursor(offset + max) : null;
    return { projects: page, cursor: next };
  }

  // Each listed project counts once per tag.
  function areaCounts() {
    const counts = new Map();
    for (const { project } of listed()) {
      for (const tag of recordAreas(project.record)) counts.set(tag, (counts.get(tag) || 0) + 1);
    }
    return counts;
  }

  const dids = () => [...accounts.keys()];
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, get, search, areaCounts, dids, version, seq };
}
