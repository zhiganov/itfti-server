import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import { InvalidProfileError } from '../atproto/identity.js';
import { COLLECTION, RECORD_KEY } from '../rules/config.js';
import { suppressedDids } from '../rules/moderation.js';
import { GROUP, GROUP_KEY, SUPPORTS } from '../rules/guilds.js';
import { CONTRIBUTION } from '../rules/projects.js';

const MIN_DELAY_MS = 1000;
const MAX_DELAY_MS = 60_000;
const HANDSHAKE_TIMEOUT_MS = 10_000;
const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;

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
    const releaseTracking = profileIndex.trackChanges?.();
    const before = profileIndex.version(did);
    try {
      const found = await readProfile(did);
      if (found) profileIndex.upsert(found);
      else profileIndex.remove(did);
    } catch (err) {
      // Only a confirmed invalid record can evict the entry on a read failure.
      if (err instanceof InvalidProfileError && profileIndex.version(did) === before) {
        profileIndex.remove(did);
      }
      logger.error(`Could not read the profile for ${did}: ${err.message}`);
    } finally {
      releaseTracking?.();
    }
  };
}

// Turns a project (or funding) event into an index change. A project event re-reads all of
// the account's projects, so a create, edit or delete of any one of them leaves
// the index matching the account's own server. A failed read keeps the old entry.
export function createProjectEventHandler({ projectIndex, readProjects, suppressed = suppressedDids, logger = console, label = 'projects' }) {
  return async function handle({ did, operation }) {
    if (!['create', 'update', 'delete'].includes(operation)) return;
    if (suppressed.has(did)) {
      projectIndex.remove(did);
      return;
    }
    try {
      const found = await readProjects(did);
      if (found) projectIndex.upsert(found);
      else projectIndex.remove(did);
    } catch (err) {
      logger.error(`Could not read the ${label} for ${did}: ${err.message}`);
    }
  };
}

// The two Jetstream routes for guild supports (#162). A supports event, or an
// event on the account's guild record, re-reads both for that account.
export function createGuildRoutes({ supportsIndex, readSupports, suppressed = suppressedDids, logger = console }) {
  const onEvent = createProjectEventHandler({ projectIndex: supportsIndex, readProjects: readSupports, suppressed, logger, label: 'guild supports' });
  return [
    { collection: SUPPORTS, onEvent },
    { collection: GROUP, rkey: GROUP_KEY, onEvent },
  ];
}

// The Jetstream route for contribution records (itfti-website#202). An event
// re-reads all of the account's contribution records.
export function createContributionRoutes({ contributionIndex, readContributions, suppressed = suppressedDids, logger = console }) {
  const onEvent = createProjectEventHandler({ projectIndex: contributionIndex, readProjects: readContributions, suppressed, logger, label: 'contribution records' });
  return [{ collection: CONTRIBUTION, onEvent }];
}

// Follows Jetstream for ItFtI commits. Messages are handled one at a time, in
// order, and the cursor moves only after a message has been handled. `routes`
// lists { collection, rkey?, onEvent }; `onEvent` alone means profile commits.
export function createJetstream({
  url,
  cursorStore,
  onEvent,
  routes = [{ collection: COLLECTION, rkey: RECORD_KEY, onEvent }],
  WebSocketImpl = WebSocket,
  timers = { setTimeout, clearTimeout },
  logger = console,
}) {
  let active = null;
  let stopped = true;
  let retry = null;
  let delay = MIN_DELAY_MS;
  let queue = Promise.resolve();

  // A configured URL that predates a route still gets that route's collection.
  const streamUrl = (() => {
    const stream = new URL(url);
    const wanted = new Set(stream.searchParams.getAll('wantedCollections'));
    for (const { collection } of routes) {
      if (wanted.has(collection)) continue;
      wanted.add(collection);
      stream.searchParams.append('wantedCollections', collection);
    }
    return stream;
  })();

  function connectUrl() {
    const cursor = cursorStore.get();
    const target = new URL(streamUrl);
    if (cursor) target.searchParams.set('cursor', String(cursor));
    return target.href;
  }

  async function handleMessage(raw) {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    const route = msg?.kind === 'commit' && routes.find((r) =>
      msg.commit?.collection === r.collection && (r.rkey === undefined || msg.commit.rkey === r.rkey));
    if (route) {
      try {
        await route.onEvent({ did: msg.did, operation: msg.commit.operation, rkey: msg.commit.rkey, time_us: msg.time_us });
      } catch (err) {
        // A failing event must not stall the stream; backfill repairs the gap.
        logger.error(`Could not handle a Jetstream event: ${err.message}`);
      }
    }
    if (Number.isFinite(msg?.time_us)) cursorStore.set(msg.time_us);
  }

  function setTimer(fn, ms) {
    const timer = timers.setTimeout(fn, ms);
    timer?.unref?.();
    return timer;
  }

  function scheduleReconnect() {
    if (stopped || retry !== null) return;
    retry = setTimer(() => {
      retry = null;
      connect();
    }, delay);
    delay = Math.min(delay * 2, MAX_DELAY_MS);
  }

  function disconnect(connection) {
    if (active !== connection) return false;
    active = null;
    timers.clearTimeout(connection.timer);
    scheduleReconnect();
    return true;
  }

  function terminate(connection, reason) {
    if (!disconnect(connection)) return;
    if (reason) logger.warn(reason);
    connection.socket.terminate();
  }

  function connect() {
    if (stopped) return;
    let socket;
    try {
      socket = new WebSocketImpl(connectUrl(), {
        perMessageDeflate: false,
        handshakeTimeout: HANDSHAKE_TIMEOUT_MS,
      });
    } catch (err) {
      logger.error(`Could not open Jetstream: ${err.message}`);
      scheduleReconnect();
      return;
    }
    const connection = { socket, timer: null, challenge: null };
    active = connection;

    function schedulePing() {
      connection.timer = setTimer(() => {
        if (active !== connection) return;
        const challenge = randomBytes(16);
        connection.challenge = challenge;
        connection.timer = setTimer(() => {
          terminate(connection, 'Jetstream pong deadline expired');
        }, PONG_TIMEOUT_MS);
        try {
          socket.ping(challenge, (err) => {
            if (err && connection.challenge === challenge) {
              terminate(connection, 'Could not send a Jetstream ping');
            }
          });
        } catch {
          terminate(connection, 'Could not send a Jetstream ping');
        }
      }, PING_INTERVAL_MS);
    }

    // Bound time to open even while waiting on DNS or a slow handshake.
    connection.timer = setTimer(() => {
      terminate(connection, 'Jetstream handshake deadline expired');
    }, HANDSHAKE_TIMEOUT_MS);
    socket.on('open', () => {
      if (active !== connection) return;
      timers.clearTimeout(connection.timer);
      schedulePing();
    });
    socket.on('pong', (data) => {
      if (active !== connection || !connection.challenge?.equals(data)) return;
      timers.clearTimeout(connection.timer);
      connection.challenge = null;
      delay = MIN_DELAY_MS;
      schedulePing();
    });
    socket.on('message', (data) => {
      if (active !== connection) return;
      delay = MIN_DELAY_MS;
      queue = queue
        .then(() => handleMessage(data.toString()))
        .catch((err) => logger.error(`Jetstream message handling failed: ${err.message}`));
    });
    socket.on('error', () => terminate(connection, 'Jetstream connection error'));
    socket.on('close', () => disconnect(connection));
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    delay = MIN_DELAY_MS;
    connect();
  }

  function stop() {
    stopped = true;
    if (retry !== null) timers.clearTimeout(retry);
    retry = null;
    if (active) terminate(active);
  }

  return { start, stop };
}
