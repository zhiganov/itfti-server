import crypto from 'node:crypto';

export const PENDING_TTL_MS = 10 * 60 * 1000;
export const MAX_PENDING_PER_DID = 10;
const MAX_WAIT_MS = 50_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{43}$/;
// Funding entries, contributions and guilds follow the project flow: claim, then settle, with a waiter.
const PROJECT_ACTIONS = new Set(['project_publish', 'project_unpublish', 'theory_unpublish', 'theory_retry', 'funding_publish', 'funding_unpublish', 'project_offer', 'project_move', 'project_contributors', 'project_readings', 'contribution_publish', 'contribution_unpublish',
  'guild_publish', 'guild_unpublish', 'support_publish', 'support_end', 'support_unpublish', 'guild_theory_publish', 'guild_theory_unpublish']);

export const validPendingId = (id) => typeof id === 'string' && ID_PATTERN.test(id);

// Pending write actions waiting for the person to confirm in their browser. An id is
// 32 random bytes, single use, and expires 10 minutes after creation. Encrypted at rest.
export function createPending({ store, now = () => Date.now() } = {}) {
  const actions = new Map();
  const waiters = new Map(); // Only action records are persisted.
  store?.register('pending-writes', actions, { encrypted: true });
  const dirty = () => store?.markDirty('pending-writes');

  function wake(id, result) {
    for (const finish of waiters.get(id) ?? []) finish(result);
  }

  function remove(id) {
    const removed = actions.delete(id);
    if (removed) wake(id, { status: 'expired' });
    return removed;
  }

  function sweep() {
    const t = now();
    for (const [id, a] of actions) if (a.expiresAt <= t) remove(id);
  }

  function create({ did, action, candidate = null, expectedCid = null, binding }) {
    sweep();
    // The cap limits open approvals. Claims and decisions keep their original expiry.
    const mine = [...actions.entries()]
      .filter(([, a]) => a.did === did && !(PROJECT_ACTIONS.has(a.action) && a.state))
      .sort((x, y) => x[1].createdAt - y[1].createdAt);
    for (const [id] of mine.slice(0, Math.max(0, mine.length - (MAX_PENDING_PER_DID - 1)))) remove(id);
    const id = crypto.randomBytes(32).toString('base64url');
    const createdAt = now();
    const record = { did, action, candidate, expectedCid: expectedCid ?? null, createdAt, expiresAt: createdAt + PENDING_TTL_MS, ...(binding && { binding }) };
    actions.set(id, PROJECT_ACTIONS.has(action) ? structuredClone(record) : record);
    dirty();
    return { id, expiresAt: new Date(createdAt + PENDING_TTL_MS).toISOString() };
  }

  function getActive(id) {
    if (!validPendingId(id)) return null;
    const a = actions.get(id);
    if (!a) return null;
    if (a.expiresAt <= now()) {
      remove(id);
      dirty();
      return null;
    }
    return a;
  }

  function peek(id) {
    const a = getActive(id);
    if (!a || !PROJECT_ACTIONS.has(a.action)) return a;
    return a.state ? null : structuredClone(a);
  }

  // Profile confirmations are consumed immediately. Projects use claim and settle.
  function take(id) {
    const a = getActive(id);
    if (!a || PROJECT_ACTIONS.has(a.action)) return null;
    actions.delete(id);
    dirty();
    return a;
  }

  function claim(id) {
    const a = getActive(id);
    if (!a || !PROJECT_ACTIONS.has(a.action) || a.state) return null;
    const claimed = structuredClone(a);
    a.state = 'processing';
    dirty();
    return claimed;
  }

  function isClaimed(id) {
    const a = getActive(id);
    return a?.state === 'processing' && PROJECT_ACTIONS.has(a.action);
  }

  function settle(id, result) {
    const a = getActive(id);
    if (!a || !PROJECT_ACTIONS.has(a.action) || a.state !== 'processing') return false;
    a.result = structuredClone(result);
    a.state = 'settled';
    dirty();
    wake(id, a.result);
    return true;
  }

  async function wait(id, { did, clientId, timeoutMs = MAX_WAIT_MS, signal } = {}) {
    const a = getActive(id);
    if (!a || !PROJECT_ACTIONS.has(a.action)) return { status: 'expired' };
    if (!did || !clientId || a.did !== did || a.binding?.clientId !== clientId) {
      throw new Error('This confirmation is unavailable for this connection.');
    }
    signal?.throwIfAborted();
    if (a.state === 'settled') return structuredClone(a.result);

    const timeout = Number.isFinite(timeoutMs) ? Math.max(0, Math.min(timeoutMs, MAX_WAIT_MS)) : MAX_WAIT_MS;
    if (!timeout) return { status: 'still_waiting' };
    return new Promise((resolve, reject) => {
      const listeners = waiters.get(id) ?? new Set();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        listeners.delete(finish);
        if (!listeners.size) waiters.delete(id);
      };
      const finish = (result) => {
        cleanup();
        resolve(structuredClone(result));
      };
      const onAbort = () => {
        cleanup();
        reject(signal.reason);
      };
      const timer = setTimeout(() => {
        // An expired action wakes every waiter. A request timeout only ends this wait.
        if (getActive(id)) finish({ status: 'still_waiting' });
      }, Math.min(timeout, a.expiresAt - now()));
      listeners.add(finish);
      waiters.set(id, listeners);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  function removeAll(did) {
    let changed = false;
    for (const [id, a] of actions) if (a.did === did) changed = remove(id) || changed;
    if (changed) dirty();
  }

  return { create, peek, take, removeAll, claim, isClaimed, settle, wait };
}
