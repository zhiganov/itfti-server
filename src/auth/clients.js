// Ported from Citizen-Infra/avails server/src/mcp/clients.js (AGPL-3.0)
import crypto from 'node:crypto';

// RFC 7591 dynamic client registry over a store-backed map. Registration is
// unauthenticated by design, so the registry is capped.
export const MAX_CLIENTS = 10_000;

export function createClientRegistry({ map, store, name = 'mcp-clients' }) {
  store.register(name, map, { encrypted: true });

  function register(registration) {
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
      createdAt: new Date().toISOString(),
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
    store.markDirty(name);
  }

  return { register, get, bindDid, markDirty: () => store.markDirty(name) };
}
