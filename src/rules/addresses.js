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

// For this session only: handles the appview or a two-way check verified.
const handles = new Map();

export function rememberHandle(did, handle) {
  const known = normaliseHandle(handle);
  if (!isDid(did) || !known) return;
  // A handle names one account at a time.
  for (const [other, value] of handles) if (value === known && other !== did) handles.delete(other);
  handles.set(did, known);
}

// The account no longer shows a verified handle.
export function forgetHandle(did) {
  handles.delete(did);
}

export const knownHandle = (did) => handles.get(did) || '';

// The handle form when it is known, else the actor as given.
export function addressActor(actor) {
  if (isDid(actor)) return knownHandle(actor) || actor;
  return normaliseHandle(actor) || actor;
}

// Said when a handle in a page address no longer leads to an account.
export const handleGoneMessage = (handle) => `No account has the handle @${handle} now. Handles can change, so this link may be out of date. Ask whoever shared it for a new one.`;
