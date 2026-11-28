import { suppressedDids } from '../rules/moderation.js';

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

const sortKey = (e) => e.record?.updatedAt || e.record?.createdAt || '';
const publicView = ({ did, handle, record, cid }) => ({ did, handle, record, cid });

// Holds the public index of org.itfti.profile records. A DID in `suppressed` is
// never stored, found or served: the check runs on every read, so adding a DID
// hides it at once.
export function createProfileIndex({ store, suppressed = suppressedDids } = {}) {
  const profiles = new Map(); // did -> { did, handle, record, cid, indexedAt }
  store?.register('profiles', profiles);
  const dirty = () => store?.markDirty('profiles');

  function upsert({ did, handle, record, cid }) {
    if (suppressed.has(did)) {
      remove(did);
      return false;
    }
    profiles.set(did, { did, handle, record, cid, indexedAt: new Date().toISOString() });
    dirty();
    return true;
  }

  function remove(did) {
    const had = profiles.delete(did);
    if (had) dirty();
    return had;
  }

  function get(did) {
    if (suppressed.has(did)) return null;
    const found = profiles.get(did);
    return found ? publicView(found) : null;
  }

  function search({ q, limit, cursor } = {}) {
    const needle = typeof q === 'string' ? q.trim().toLowerCase() : '';
    const max = clampLimit(limit);
    const offset = decodeCursor(cursor);
    const matches = [...profiles.values()].filter((e) => {
      if (suppressed.has(e.did)) return false;
      if (!needle) return true;
      const haystack = [e.handle, e.record?.summary, ...(e.record?.areas || [])];
      return haystack.some((s) => typeof s === 'string' && s.toLowerCase().includes(needle));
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

  // Every indexed DID, suppressed or not, so a backfill can drop stale entries.
  const dids = () => [...profiles.keys()];

  return { upsert, remove, get, search, dids };
}
