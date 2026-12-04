import crypto from 'node:crypto';
import { SCOPE } from '../rules/config.js';

const ACCESS_TTL_S = 30 * 60;
export const IDENTITY_SCOPE = 'atproto';

// Only the deployment configuration can select a resource, scope and signing key.
export function createExternalTokens({ resource, scope, privateKeyB64 }, { issuer, upstreamJwks }) {
  if ([resource, scope, privateKeyB64].every((value) => value === undefined)) return null;

  const url = typeof resource === 'string' && URL.parse(resource);
  if (!url || !/^https:\/\/[^/\s]/i.test(resource) || /[\s\\#]/.test(resource) ||
    url.username || url.password || (url.origin === issuer && /^\/(?:mcp\/?)?$/i.test(url.pathname))) {
    throw new Error('EXTERNAL_MCP_RESOURCE_URL must be a distinct HTTPS resource URL without credentials or a fragment');
  }
  // RFC 6749 scope-token: one case-sensitive token, without spaces, quotes or backslashes.
  if (typeof scope !== 'string' || !scope || /[^\x21\x23-\x5b\x5d-\x7e]/.test(scope) || SCOPE.split(' ').includes(scope)) {
    throw new Error('EXTERNAL_MCP_SCOPE must be one scope distinct from the profile scopes');
  }

  let privateKey;
  let kid;
  try {
    const jwk = JSON.parse(Buffer.from(privateKeyB64, 'base64').toString('utf8'));
    if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || typeof jwk.d !== 'string' ||
      typeof jwk.kid !== 'string' || !jwk.kid.trim() || jwk.kid.length > 128 ||
      (jwk.alg !== undefined && jwk.alg !== 'ES256') || (jwk.use !== undefined && jwk.use !== 'sig')) {
      throw new Error('Expected a private ES256 JWK with kid');
    }
    privateKey = crypto.createPrivateKey({ key: jwk, format: 'jwk' });
    kid = jwk.kid;
  } catch {
    throw new Error('EXTERNAL_MCP_SIGNING_KEY must be a base64-encoded private ES256 JWK with a kid of at most 128 characters');
  }

  const { kty, crv, x, y } = crypto.createPublicKey(privateKey).export({ format: 'jwk' });
  if (upstreamJwks?.keys?.some((key) => key.kty === kty && key.crv === crv && key.x === x && key.y === y)) {
    throw new Error('EXTERNAL_MCP_SIGNING_KEY must differ from ATPROTO_PRIVATE_KEY');
  }
  const jwks = { keys: [{ kty, crv, x, y, kid, alg: 'ES256', use: 'sig' }] };

  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = encode({ alg: 'ES256', typ: 'at+jwt', kid });
  function sign({ did, clientId, now }) {
    const iat = Math.floor(now / 1000);
    const claims = encode({
      iss: issuer, aud: resource, sub: did, iat, exp: iat + ACCESS_TTL_S,
      jti: crypto.randomUUID(), client_id: clientId, scope,
    });
    const message = `${header}.${claims}`;
    const signature = crypto.sign('sha256', Buffer.from(message), { key: privateKey, dsaEncoding: 'ieee-p1363' });
    return `${message}.${signature.toString('base64url')}`;
  }

  return { resource, scope, jwks, sign, expiresIn: ACCESS_TTL_S };
}
