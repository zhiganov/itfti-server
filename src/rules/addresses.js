// Page addresses name an account by its handle where the app has verified one
// (itfti-website#163): /project/citizen-infra.org/<key> rather than the DID.
// Handles can change, so records keep DIDs and the DID form stays a valid,
// permanent address. This module holds no DOM, so the share function can use it.

const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

// A lowercase handle without "@". Bluesky's "handle.invalid" means unverified.
export const validHandle = (value) => typeof value === 'string' && value !== 'handle.invalid' && value.length <= 253 && HANDLE.test(value);

// A handle as typed or linked ("@Name.Example") in its address form, or ''.
export function normaliseHandle(value) {
  if (typeof value !== 'string') return '';
  const handle = value.trim().replace(/^@/, '').toLowerCase();
  return validHandle(handle) ? handle : '';
}

const isDid = (value) => typeof value === 'string' && /^did:[a-z]+:\S+$/.test(value);

// Handles the appview or a two-way check verified. The browser keeps them for a
// session; the server vendors this module and runs for days, so the cache is
// capped and entries age out (itfti-website#165). Map order is oldest first.
export const MAX_HANDLES = 5000;
export const HANDLE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const handles = new Map(); // did -> { handle, at }
const owners = new Map(); // handle -> did
let now = () => Date.now();

export function rememberHandle(did, handle) {
  const known = normaliseHandle(handle);
  if (!isDid(did) || !known) return;
  // A handle names one account at a time.
  const previous = owners.get(known);
  if (previous && previous !== did) handles.delete(previous);
  forgetHandle(did);
  handles.set(did, { handle: known, at: now() });
  owners.set(known, did);
  while (handles.size > MAX_HANDLES) forgetHandle(handles.keys().next().value);
}

// The account no longer shows a verified handle.
export function forgetHandle(did) {
  const entry = handles.get(did);
  if (!entry) return;
  handles.delete(did);
  if (owners.get(entry.handle) === did) owners.delete(entry.handle);
}

export function knownHandle(did) {
  const entry = handles.get(did);
  if (!entry) return '';
  if (now() - entry.at > HANDLE_MAX_AGE_MS) {
    forgetHandle(did);
    return '';
  }
  return entry.handle;
}

// For tests: the cache size, a clock, and a way to start empty.
export const handleCount = () => handles.size;
export function setHandleClock(clock) { now = clock || (() => Date.now()); }
export function clearHandles() { handles.clear(); owners.clear(); }

// The handle form when it is known, else the actor as given.
export function addressActor(actor) {
  if (isDid(actor)) return knownHandle(actor) || actor;
  return normaliseHandle(actor) || actor;
}

// Said when a handle in a page address no longer leads to an account.
export const handleGoneMessage = (handle) => `No account has the handle @${handle} now. Handles can change, so this link may be out of date. Ask whoever shared it for a new one.`;
