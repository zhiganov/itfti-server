import { COLLECTION } from '../rules/config.js';
import { hasLongArray } from '../rules/transport.js';
import { suppressedDids } from '../rules/moderation.js';
import { InvalidProfileError } from '../atproto/identity.js';

const PAGE_LIMIT = 1000;
const MAX_RELAY_ARRAY_ITEMS = 2 * PAGE_LIMIT;
const MAX_RELAY_BYTES = 512 * 1024;
const RELAY_TIMEOUT_MS = 15_000;
const MAX_PAGES = 100;
const CONCURRENCY = 5;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

async function readRelayPage(response) {
  const tooLarge = () => new Error('the relay response exceeded 512 KiB');
  if (!response.ok || Number(response.headers.get('content-length')) > MAX_RELAY_BYTES) {
    void response.body?.cancel().catch(() => {});
    if (!response.ok) throw new Error(`the relay answered ${response.status}`);
    throw tooLarge();
  }
  if (!response.body) throw new Error('the relay returned no response body');

  const reader = response.body.getReader();
  const bytes = Buffer.allocUnsafe(MAX_RELAY_BYTES);
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength > bytes.length - size) throw tooLarge();
      bytes.set(value, size);
      size += value.byteLength;
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  const page = JSON.parse(new TextDecoder().decode(bytes.subarray(0, size)));
  if (hasLongArray(page, MAX_RELAY_ARRAY_ITEMS)) throw new Error('the relay response has an unexpectedly long list');
  return page;
}

// Lists accounts from the relay and re-reads both listed and missing profiles.
// The project index uses it too: pass it as `profileIndex`, its account reader
// as `readProfile`, with `collection` and `label` set for projects.
// Confirmed missing/invalid records are removed; failed reads retain the relay's
// bulk-removal safeguard. It repairs anything the Jetstream stream missed.
export function createBackfill({
  profileIndex,
  readProfile,
  relayUrl,
  collection = COLLECTION,
  label = 'profile',
  fetcher = globalThis.fetch,
  suppressed = suppressedDids,
  intervalMs = SIX_HOURS_MS,
  logger = console,
  setInterval: setIntervalImpl = globalThis.setInterval,
  clearInterval: clearIntervalImpl = globalThis.clearInterval,
}) {
  let running = false;
  let timer = null;

  // Returns the listed DIDs and whether the listing reached its end.
  async function listDids() {
    const dids = [];
    let cursor;
    for (let page = 0; page < MAX_PAGES; page++) {
      const query = new URLSearchParams({ collection, limit: String(PAGE_LIMIT) });
      if (cursor) query.set('cursor', cursor);
      const response = await fetcher(`${relayUrl}/xrpc/com.atproto.sync.listReposByCollection?${query}`, {
        cache: 'no-store',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
      });
      const data = await readRelayPage(response);
      for (const repo of data.repos || []) if (typeof repo?.did === 'string') dids.push(repo.did);
      const repos = data.repos || [];
      if (!repos.length && data.cursor) throw new Error('the relay returned an empty page that still has a cursor');
      if (!data.cursor || !repos.length) return { dids, complete: true };
      cursor = data.cursor;
    }
    return { dids, complete: false };
  }

  async function refresh(did, { maxVersion } = {}) {
    if (maxVersion !== undefined && profileIndex.version(did) > maxVersion) return null;
    if (suppressed.has(did)) {
      profileIndex.remove(did);
      return null;
    }
    const before = profileIndex.version(did);
    try {
      const found = await readProfile(did);
      // Jetstream may have changed this DID while we were reading: its result is newer.
      if (profileIndex.version(did) !== before) return null;
      if (found) profileIndex.upsert(found);
      else profileIndex.remove(did);
    } catch (err) {
      if (profileIndex.version(did) !== before) return null;
      if (err instanceof InvalidProfileError) {
        profileIndex.remove(did);
        logger.warn(`Backfill removed an invalid ${label} for ${did}`);
        return null;
      }
      logger.error(`Backfill could not read the ${label} for ${did}: ${err.message}`);
      return { did, version: before };
    }
    return null;
  }

  async function refreshAll(dids, options) {
    const queue = [...dids];
    const unverified = [];
    await Promise.all(
      Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
        while (queue.length) {
          const result = await refresh(queue.shift(), options);
          if (result) unverified.push(result);
        }
      }),
    );
    return unverified;
  }

  async function run() {
    if (running) return;
    running = true;
    const releaseTracking = profileIndex.trackChanges?.();
    try {
      const startSeq = profileIndex.seq();
      let listing;
      try {
        listing = await listDids();
      } catch (err) {
        logger.error(`Backfill could not list ${label}s: ${err.message}. Nothing was removed.`);
        return;
      }
      if (!listing.complete) {
        logger.error(`Backfill stopped after ${MAX_PAGES} pages without reaching the end of the listing. Nothing was removed.`);
      }
      await refreshAll(new Set(listing.dids));
      if (listing.complete) {
        const listed = new Set(listing.dids);
        // Skip DIDs changed since the run began: the listing is older than they are.
        const stale = profileIndex.dids().filter((did) => !listed.has(did) && profileIndex.version(did) <= startSeq);
        // The PDS is authoritative even when the relay omits an account. Confirmed
        // deletions/invalid records bypass the relay's bulk-removal safety limit.
        const failed = await refreshAll(stale, { maxVersion: startSeq });
        // A later event may have landed while a different missing DID was read.
        const unverified = failed.filter(({ did, version }) => profileIndex.version(did) === version);
        const indexed = profileIndex.dids();
        // Keep the existing conservative relay fallback only for failed source reads.
        if (unverified.length && (!listed.size || unverified.length > indexed.length / 2)) {
          logger.error(
            `Backfill refused to remove ${unverified.length} of ${indexed.length} indexed ${label}s without a confirmed source read (relay listed ${listed.size}).`,
          );
        } else {
          for (const { did, version } of unverified) {
            if (profileIndex.version(did) === version) profileIndex.remove(did);
          }
        }
      }
    } finally {
      releaseTracking?.();
      running = false;
    }
  }

  function start() {
    if (timer) return;
    run().catch((err) => logger.error(`Backfill failed: ${err.message}`));
    timer = setIntervalImpl(() => {
      run().catch((err) => logger.error(`Backfill failed: ${err.message}`));
    }, intervalMs);
    timer.unref?.();
  }

  function stop() {
    if (timer) clearIntervalImpl(timer);
    timer = null;
  }

  return { run, start, stop };
}
