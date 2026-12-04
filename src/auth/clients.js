// Ported from Citizen-Infra/avails server/src/mcp/clients.js (AGPL-3.0)
import crypto from 'node:crypto';

// RFC 7591 dynamic client registry over a store-backed map. Registration is
// unauthenticated by design, so the registry is capped.
export const MAX_CLIENTS = 10_000;
const UNBOUND_TTL_MS = 24 * 60 * 60 * 1000;

export function createClientRegistry({ map, store, name = 'mcp-clients', now = Date.now }) {
  store.register(name, map, { encrypted: true });

  // Drops clients that are unbound for 24 hours (never signed in, or signed out: the clock
  // starts at registration or at the sign-out, whichever is later), and bound clients
  // whose refresh token has expired (nothing can renew them).
  function evict() {
    const at = now();
    let removed = 0;
    for (const [id, c] of map) {
      const unbound = !c.did && Math.max(Date.parse(c.createdAt) || 0, c.unboundAt || 0) < at - UNBOUND_TTL_MS;
      const expiries = [c.refreshTokenExpiresAt, c.externalRefresh?.refreshTokenExpiresAt].filter(Number.isFinite);
      const lapsed = c.did && expiries.length > 0 && expiries.every((expiry) => expiry <= at);
      if (unbound || lapsed) {
        map.delete(id);
        removed++;
      }
    }
    if (removed) store.markDirty(name);
    return removed;
  }

  function register(registration) {
    evict();
    if (map.size >= MAX_CLIENTS) throw new Error('client registry is full');
    const client_id = crypto.randomUUID();
    const client = {
      client_id,
      redirect_uris: registration.redirect_uris,
      client_name: registration.client_name,
      grant_types: registration.grant_types || ['authorization_code'],
      response_types: registration.response_types || ['code'],
      token_endpoint_auth_method: registration.token_endpoint_auth_method || 'none',
      application_type: registration.application_type || 'native',
      did: null,
      createdAt: new Date(now()).toISOString(),
    };
    map.set(client_id, client);
    store.markDirty(name);
    return client;
  }

  function get(clientId) {
    return typeof clientId === 'string' ? map.get(clientId) || null : null;
  }

  function bindDid(clientId, did) {
    const client = map.get(clientId);
    if (!client) throw new Error(`Client not found: ${clientId}`);
    client.did = did;
    delete client.unboundAt;
    store.markDirty(name);
  }

  // Sign-out: the client is free to bind to another account. It is evicted 24 hours from now
  // if nobody signs in on it.
  function unbind(clientId) {
    const client = map.get(clientId);
    if (!client) return;
    client.did = null;
    delete client.profileUpdateGrant;
    delete client.textPublishing;
    client.unboundAt = now();
    store.markDirty(name);
  }

  const list = () => [...map.values()];

  return { register, get, list, bindDid, unbind, evict, markDirty: () => store.markDirty(name) };
}
