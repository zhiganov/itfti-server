import { COLLECTION, RECORD_KEY } from '../rules/config.js';
import { suppressedDids } from '../rules/moderation.js';

const MIN_DELAY_MS = 1000;
const MAX_DELAY_MS = 60_000;

// The resume point for the stream, saved with the index.
export function createCursorStore(store) {
  const map = new Map();
  store?.register('jetstream', map);
  return {
    get: () => map.get('cursor') ?? null,
    set(timeUs) {
      map.set('cursor', timeUs);
      store?.markDirty('jetstream');
    },
  };
}

// Turns a profile event into an index change. The event body is never trusted:
// create and update re-read the record from the account's own server.
export function createProfileEventHandler({ profileIndex, readProfile, suppressed = suppressedDids, logger = console }) {
  return async function handle({ did, operation }) {
    if (operation === 'delete') {
      profileIndex.remove(did);
      return;
    }
    if (operation !== 'create' && operation !== 'update') return;
    if (suppressed.has(did)) {
      profileIndex.remove(did);
      return;
    }
    try {
      const found = await readProfile(did);
      if (found) profileIndex.upsert(found);
      else profileIndex.remove(did);
    } catch (err) {
      // Keep what we have; the next backfill catches anything missed.
      logger.error(`Could not read the profile for ${did}: ${err.message}`);
    }
  };
}

// Follows Jetstream for profile commits. Messages are handled one at a time, in
// order, and the cursor moves only after a message has been handled.
export function createJetstream({
  url,
  cursorStore,
  onEvent,
  WebSocketImpl = globalThis.WebSocket,
  timers = { setTimeout, clearTimeout },
  logger = console,
}) {
  let ws = null;
  let stopped = true;
  let retry = null;
  let delay = MIN_DELAY_MS;
  let queue = Promise.resolve();

  function connectUrl() {
    const cursor = cursorStore.get();
    return cursor ? `${url}&cursor=${cursor}` : url;
  }

  async function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg?.kind === 'commit' && msg.commit?.collection === COLLECTION && msg.commit.rkey === RECORD_KEY) {
      try {
        await onEvent({ did: msg.did, operation: msg.commit.operation, time_us: msg.time_us });
      } catch (err) {
        // A failing event must not stall the stream; backfill repairs the gap.
        logger.error(`Could not handle a Jetstream event: ${err.message}`);
      }
    }
    if (Number.isFinite(msg?.time_us)) cursorStore.set(msg.time_us);
  }

  function scheduleReconnect() {
    if (stopped || retry) return;
    retry = timers.setTimeout(() => {
      retry = null;
      connect();
    }, delay);
    retry?.unref?.();
    delay = Math.min(delay * 2, MAX_DELAY_MS);
  }

  function connect() {
    if (stopped) return;
    let socket;
    try {
      socket = new WebSocketImpl(connectUrl());
    } catch (err) {
      logger.error(`Could not open Jetstream: ${err.message}`);
      scheduleReconnect();
      return;
    }
    ws = socket;
    socket.addEventListener('message', (event) => {
      if (socket !== ws) return;
      delay = MIN_DELAY_MS;
      queue = queue
        .then(() => handleMessage(typeof event.data === 'string' ? event.data : String(event.data)))
        .catch((err) => logger.error(`Jetstream message handling failed: ${err.message}`));
    });
    socket.addEventListener('error', () => {
      logger.warn('Jetstream connection error');
      try { socket.close(); } catch { /* already closed */ }
    });
    socket.addEventListener('close', () => {
      if (socket !== ws) return;
      ws = null;
      scheduleReconnect();
    });
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    delay = MIN_DELAY_MS;
    connect();
  }

  function stop() {
    stopped = true;
    if (retry) timers.clearTimeout(retry);
    retry = null;
    const socket = ws;
    ws = null;
    try { socket?.close(); } catch { /* already closed */ }
  }

  return { start, stop };
}
