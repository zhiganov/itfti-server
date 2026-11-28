// Ported from Citizen-Infra/avails server/src/lib/bearerAuth.js (AGPL-3.0)

/**
 * The Bearer credential from an Authorization header, or null.
 *
 * Deliberately does NOT read query parameters. A credential in a URL is
 * recorded by server access logs, upstream proxies and CDNs, browser history,
 * and Referer headers on any outbound link (avails#156).
 *
 * @param {{headers?: Record<string, unknown>}} req
 * @returns {string|null}
 */
export function bearerFrom(req) {
  const header = req?.headers?.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) return null;
  const token = header.slice('Bearer '.length).trim();
  return token || null;
}
