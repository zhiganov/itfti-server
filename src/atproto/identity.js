import { createApi } from '../rules/api.js';

// Thin wrapper over the vendored app code, so identity checks and record
// validation stay identical to the app's. `fetcher` is injectable for tests.
export function createIdentity({ fetcher } = {}) {
  const api = createApi(fetcher);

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

  return { resolveActor, readProfile };
}
