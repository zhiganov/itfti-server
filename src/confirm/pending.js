import crypto from 'node:crypto';

export const PENDING_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_PER_DID = 10;
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export const validPendingId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

// Pending write actions waiting for the person to confirm in their browser. An id is
// 32 random bytes, single use, and expires 10 minutes after creation. Encrypted at rest.
export function createPending({ store, now = () => Date.now() } = {}) {
  const actions = new Map(); // id -> { did, action, candidate, expectedCid, createdAt, expiresAt }
  store?.register('pending-writes', actions, { encrypted: true });
  const dirty = () => store?.markDirty('pending-writes');

  function sweep() {
    const t = now();
    for (const [id, a] of actions) if (a.expiresAt <= t) actions.delete(id);
  }

  function create({ did, action, candidate = null, expectedCid = null, binding }) {
    sweep();
    const mine = [...actions.entries()].filter(([, a]) => a.did === did).sort((x, y) => x[1].createdAt - y[1].createdAt);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - (MAX_PENDING_PER_DID - 1)))) actions.delete(id);
    const id = crypto.randomBytes(32).toString('base64url');
    const createdAt = now();
    actions.set(id, { did, action, candidate, expectedCid: expectedCid ?? null, createdAt, expiresAt: createdAt + PENDING_TTL_MS, ...(binding && { binding }) });
    dirty();
    return { id, expiresAt: new Date(createdAt + PENDING_TTL_MS).toISOString() };
  }

  function peek(id) {
    if (!validPendingId(id)) return null;
    const a = actions.get(id);
    if (!a) return null;
    if (a.expiresAt <= now()) {
      actions.delete(id);
      dirty();
      return null;
    }
    return a;
  }

  // Reads and deletes in one synchronous step, so an id can be used once.
  function take(id) {
    const a = peek(id);
    if (!a) return null;
    actions.delete(id);
    dirty();
    return a;
  }

  function removeAll(did) {
    let changed = false;
    for (const [id, a] of actions) if (a.did === did) changed = actions.delete(id) || changed;
    if (changed) dirty();
  }

  return { create, peek, take, removeAll };
}
