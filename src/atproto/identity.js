import { createApi } from '../rules/api.js';
import { guardFetcher } from './safeFetch.js';

export { guardFetcher, isBlockedAddress } from './safeFetch.js';

// Thin wrapper over the vendored app code, so identity checks and record
// validation stay identical to the app's. `fetcher` and `lookup` are injectable for tests.
export function createIdentity({ fetcher, lookup } = {}) {
  const api = createApi(guardFetcher(fetcher, lookup));

  const resolveActor = (actor) => api.resolveDid(actor);

  async function readProfile(did) {
    const { record, cid, source } = await api.readRecord(did);
    if (!record) return null;
    let handle = did;
    try {
      handle = (await api.readIdentity(did)).handle;
    } catch {
      // A missing Bluesky profile must not hide an index entry.
    }
    return { did, handle, record, cid, source };
  }

  // Like readProfile, but also answers for a person with no record yet: { record: null, cid: null, source }.
  // Its source names the account server that would receive a write.
  async function readTarget(did) {
    const { record, cid, source } = await api.readRecord(did);
    return { record, cid, source };
  }

  return { resolveActor, readProfile, readTarget };
}
