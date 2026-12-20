import { guardFetcher } from '../atproto/safeFetch.js';
import { HOLDER_ERROR, projectSearch } from './routes.js';

// The vendored app API reads the public index at its public address. On this
// server that would be a call to itself, so the reads the notification tool
// makes (projects and contributions) are answered from the indexes in memory,
// with the same query handling as the public routes (#95). Anything else goes
// to the network as before.
export const INDEX_ORIGIN = 'https://mcp.itfti.org';

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export function localIndexFetcher({ projectIndex, contributionIndex }, fallback = guardFetcher()) {
  return async (url, init) => {
    let parsed;
    try { parsed = new URL(url); } catch { return fallback(url, init); }
    if (parsed.origin === INDEX_ORIGIN) {
      // A repeated name becomes a list, as Express parses it for the public
      // routes, so it is refused the same way rather than the last one winning.
      const query = Object.create(null);
      for (const [name, value] of parsed.searchParams) query[name] = name in query ? [].concat(query[name], value) : value;
      if (parsed.pathname === '/api/projects' && projectIndex) return json(200, projectIndex.search(projectSearch(query)));
      if (parsed.pathname === '/api/contributions' && contributionIndex) {
        const found = typeof query.holder === 'string' ? contributionIndex.forHolder(query.holder) : null;
        return found ? json(200, found) : json(400, { error: HOLDER_ERROR });
      }
    }
    return fallback(url, init);
  };
}
