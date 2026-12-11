// An account is named by its display name, then its @handle, then
// "Unnamed account". A DID never stands in for an account in what people read.
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
export const NO_HANDLE = 'Unnamed account';

export function handleOf(account) {
  const handle = typeof account?.handle === 'string' ? account.handle.toLowerCase() : '';
  return handle !== 'handle.invalid' && handle.length <= 253 && HANDLE.test(handle) ? `@${handle}` : '';
}

export const accountName = (account) => account?.displayName?.trim() || handleOf(account) || NO_HANDLE;

// "Name (@handle)" when both are known, else whichever is.
export function accountLabel(account) {
  const name = account?.displayName?.trim();
  const handle = handleOf(account);
  return name && handle ? `${name} (${handle})` : name || handle || NO_HANDLE;
}
