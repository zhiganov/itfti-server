import { COLLECTION } from '../rules/config.js';
import { boundedFetch } from '../rules/transport.js';
import { suppressedDids } from '../rules/moderation.js';

const PAGE_LIMIT = 1000;
const MAX_PAGES = 100;
const CONCURRENCY = 5;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

// Lists every account with a profile record from the relay, re-reads each one,
// and drops index entries the relay no longer lists. It repairs anything the
// Jetstream stream missed.
export function createBackfill({
  profileIndex,
  readProfile,
  relayUrl,
  fetcher = boundedFetch,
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
      const query = new URLSearchParams({ collection: COLLECTION, limit: String(PAGE_LIMIT) });
      if (cursor) query.set('cursor', cursor);
      const response = await fetcher(`${relayUrl}/xrpc/com.atproto.sync.listReposByCollection?${query}`, {
        cache: 'no-store',
        credentials: 'omit',
      });
      if (!response.ok) throw new Error(`the relay answered ${response.status}`);
      const data = await response.json();
      for (const repo of data.repos || []) if (typeof repo?.did === 'string') dids.push(repo.did);
      const repos = data.repos || [];
      if (!repos.length && data.cursor) throw new Error('the relay returned an empty page that still has a cursor');
      if (!data.cursor || !repos.length) return { dids, complete: true };
      cursor = data.cursor;
    }
    return { dids, complete: false };
  }

  async function refresh(did) {
    if (suppressed.has(did)) {
      profileIndex.remove(did);
      return;
    }
    const before = profileIndex.version(did);
    try {
      const found = await readProfile(did);
      // Jetstream may have changed this DID while we were reading: its result is newer.
      if (profileIndex.version(did) !== before) return;
      if (found) profileIndex.upsert(found);
      else profileIndex.remove(did);
    } catch (err) {
      logger.error(`Backfill could not read the profile for ${did}: ${err.message}`);
    }
  }

  async function run() {
    if (running) return;
    running = true;
    try {
      const startSeq = profileIndex.seq();
      let listing;
      try {
        listing = await listDids();
      } catch (err) {
        logger.error(`Backfill could not list profiles: ${err.message}. Nothing was removed.`);
        return;
      }
      if (!listing.complete) {
        logger.error(`Backfill stopped after ${MAX_PAGES} pages without reaching the end of the listing. Nothing was removed.`);
      }
      const queue = [...new Set(listing.dids)];
      await Promise.all(
        Array.from({ length: Math.min(CONCURRENCY, queue.length) }, async () => {
          while (queue.length) await refresh(queue.shift());
        }),
      );
      if (listing.complete) {
        const listed = new Set(listing.dids);
        const indexed = profileIndex.dids();
        // Skip DIDs changed since the run began: the listing is older than they are.
        const stale = indexed.filter((did) => !listed.has(did) && profileIndex.version(did) <= startSeq);
        if (indexed.length && (!listed.size || stale.length > indexed.length / 2)) {
          logger.error(
            `Backfill refused to remove ${stale.length} of ${indexed.length} indexed profiles (relay listed ${listed.size}). Nothing was removed.`,
          );
        } else {
          for (const did of stale) profileIndex.remove(did);
        }
      }
    } finally {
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
