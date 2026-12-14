import { suppressedDids } from '../rules/moderation.js';
import { normaliseArea } from '../rules/profile.js';

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;
const MAX_AREAS = 500;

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

const sortKey = (e) => {
  const updated = Date.parse(e.record?.updatedAt);
  if (Number.isFinite(updated)) return updated;
  const created = Date.parse(e.record?.createdAt);
  return Number.isFinite(created) ? created : -Infinity;
};
// Entries saved before display names were indexed have none until the next re-read.
const publicView = ({ did, handle, displayName, record, cid }) => ({ did, handle, displayName: displayName ?? '', record, cid });

// Holds the public index of org.itfti.profile records. A DID in `suppressed` is
// never stored, found or served: the check runs on every read, so adding a DID
// hides it at once.
export function createProfileIndex({ store, suppressed = suppressedDids } = {}) {
  const profiles = new Map(); // did -> { did, handle, displayName, record, cid, indexedAt }
  store?.register('profiles', profiles);
  const dirty = () => store?.markDirty('profiles');
  // Readers hold stamps only while comparing versions around an asynchronous read.
  const touched = new Map(); // did -> stamp
  let stamp = 0;
  let readers = 0;
  const touch = (did) => {
    if (readers) touched.set(did, ++stamp);
  };
  function trackChanges() {
    readers++;
    return () => {
      if (--readers === 0) touched.clear();
    };
  }

  function upsert({ did, handle, displayName = '', record, cid }) {
    touch(did);
    if (suppressed.has(did)) {
      remove(did);
      return false;
    }
    profiles.set(did, { did, handle, displayName, record, cid, indexedAt: new Date().toISOString() });
    dirty();
    return true;
  }

  function remove(did) {
    touch(did);
    const had = profiles.delete(did);
    if (had) dirty();
    return had;
  }

  function get(did) {
    if (suppressed.has(did)) return null;
    const found = profiles.get(did);
    return found ? publicView(found) : null;
  }

  function search({ q, area, limit, cursor } = {}) {
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    const areaNeedle = typeof area === 'string' ? normaliseArea(area) : '';
    const areaText = typeof q === 'string' ? normaliseArea(q) : '';
    const max = clampLimit(limit);
    const offset = decodeCursor(cursor);
    const matches = [...profiles.values()].filter((e) => {
      if (suppressed.has(e.did)) return false;
      const areas = recordAreas(e.record);
      if (areaNeedle && !areas.has(areaNeedle)) return false;
      if (!needle) return true;
      const haystack = [e.handle, e.displayName, e.record?.summary];
      return haystack.some((s) => typeof s === 'string' && s.toLowerCase().includes(needle))
        || [...areas].some((tag) => tag.includes(areaText));
    });
    matches.sort((a, b) => {
      const ka = sortKey(a);
      const kb = sortKey(b);
      if (ka !== kb) return ka < kb ? 1 : -1;
      return a.did < b.did ? -1 : a.did > b.did ? 1 : 0;
    });
    const page = matches.slice(offset, offset + max).map(publicView);
    const next = offset + max < matches.length ? encodeCursor(offset + max) : null;
    return { profiles: page, cursor: next };
  }

  // `extra` adds counts from other indexed records (projects) to the profiles'.
  function listAreas(extra = new Map()) {
    const counts = new Map(extra);
    for (const entry of profiles.values()) {
      if (suppressed.has(entry.did)) continue;
      for (const area of recordAreas(entry.record)) counts.set(area, (counts.get(area) || 0) + 1);
    }
    return [...counts].map(([area, count]) => ({ area, count }))
      .sort((a, b) => b.count - a.count || (a.area < b.area ? -1 : a.area > b.area ? 1 : 0))
      .slice(0, MAX_AREAS);
  }

  // Every indexed DID, suppressed or not, so a backfill can drop stale entries.
  const dids = () => [...profiles.keys()];

  // Last stamp for a DID during the tracked reads (0 if untouched), and the current stamp.
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, get, search, listAreas, dids, version, seq, trackChanges };
}
