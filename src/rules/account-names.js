import { validHandle } from './account-search.js';

// How the app names an account: its Bluesky display name, then its @handle.
// A DID is an address, never a name, so it is never shown in its place. An
// account with no valid handle (or whose details can't be read) is named
// plainly instead.
export const NO_HANDLE = 'Unnamed account';

export function handleOf(identity) {
  const handle = typeof identity?.handle === 'string' ? identity.handle.toLowerCase() : '';
  return validHandle(handle) ? `@${handle}` : '';
}

export const accountName = (identity) => identity?.displayName?.trim() || handleOf(identity) || NO_HANDLE;
