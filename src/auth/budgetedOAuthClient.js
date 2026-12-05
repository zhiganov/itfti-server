// Ported from Citizen-Infra/avails server/src/lib/budgetedOAuthClient.js (AGPL-3.0)
import { NodeOAuthClient, OAuthSession } from '@atproto/oauth-client-node';
import { JoseKey } from '@atproto/jwk-jose';
import { createOAuthBudgetFetch } from './oauthInputBudget.js';

// Same per-DID lock as SessionGetter in the pinned OAuth client. Replacing or
// removing a saved grant must not race a refresh that writes to the same slot.
export const oauthSessionLock = (did) => `@atproto-oauth-client-${did}`;

// Use the SDK's explicit session-construction hook, not URL classification:
// metadata/DID/PAR/token/refresh operations keep the bounded transport, while
// authenticated PDS record fetches retain the original transport. SessionGetter
// still uses the bounded server factory when a record request refreshes tokens.
export class BudgetedOAuthClient extends NodeOAuthClient {
  constructor({ fetch = globalThis.fetch, ...options }) {
    super({ ...options, fetch: createOAuthBudgetFetch(fetch) });
    this.resourceFetch = fetch;
  }

  createSession(server, sub) {
    const sessionGetter = this.sessionGetter;
    const key = JSON.stringify(server.dpopKey.bareJwk);
    const ownsGrant = (session) => session && JSON.stringify(session.dpopKey.bareJwk) === key;
    // A request restored just before reauthorization may still hold the old
    // DPoP signer. It cannot use newer tokens or delete the replacement slot.
    const boundGetter = {
      async get(did, options) {
        if (!ownsGrant(await sessionGetter.getStored(did))) throw new Error('OAuth session changed');
        const session = await sessionGetter.get(did, options);
        if (!ownsGrant(session)) throw new Error('OAuth session changed');
        return session;
      },
      delStored: (did, cause) => this.runtime.usingLock(oauthSessionLock(did), async () => {
        if (ownsGrant(await sessionGetter.getStored(did))) await sessionGetter.delStored(did, cause);
      }),
    };
    return new OAuthSession(server, sub, boundGetter, this.resourceFetch);
  }

  async revokeStoredSession({ tokenSet, dpopJwk, authMethod = 'legacy' }) {
    const key = await JoseKey.fromJWK(dpopJwk);
    const server = await this.serverFactory.fromIssuer(tokenSet.iss, authMethod, key);
    if (!server.serverMetadata.revocation_endpoint) return false;
    // Use the SDK's guarded, authenticated DPoP transport. Its revoke() helper
    // swallows failures, and session.signOut() would delete the current DID slot.
    try {
      await server.request('revocation', { token: tokenSet.refresh_token ?? tokenSet.access_token });
    } catch (err) {
      // RFC 7009 acknowledges revocation with HTTP 200 and may send no JSON.
      // The SDK's JSON reader can reject that response while preserving it.
      if (!(err.response instanceof Response) || err.response.status !== 200) throw err;
    }
    return true;
  }
}
