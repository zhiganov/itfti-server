// Shared fakes for the index tests. Every DID here is fictional.
export const did = (letter) => `did:plc:${letter.repeat(24)}`;

export const MCP_HEADERS = Object.freeze({
  'mcp-protocol-version': '2025-11-25',
  accept: 'application/json, text/event-stream',
});

export function stubLogger() {
  const logs = { info: [], warn: [], error: [], log: [] };
  const mk = (k) => (...a) => logs[k].push(a.join(' '));
  return { logs, info: mk('info'), warn: mk('warn'), error: mk('error'), log: mk('log') };
}

export function fakeStore() {
  const maps = new Map();
  const dirty = [];
  return {
    maps,
    dirty,
    register: (name, map) => maps.set(name, map),
    markDirty: (name) => dirty.push(name),
  };
}

export function entry(letter, { handle, displayName = '', summary = 'Fictional repair work.', areas = [], createdAt = '2026-01-01T00:00:00Z', updatedAt } = {}) {
  const record = { $type: 'org.itfti.profile', summary, createdAt, areas };
  if (updatedAt) record.updatedAt = updatedAt;
  return { did: did(letter), handle: handle || `${letter}.example.test`, displayName, record, cid: `cid-${letter}` };
}

// Ports that fetch (undici) refuses with "bad port", from the WHATWG Fetch standard's blocked list.
export const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95, 101, 102, 103, 104, 109, 110, 111, 113,
  115, 117, 119, 123, 135, 137, 139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556,
  563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667,
  6668, 6669, 6679, 6697, 10080,
]);

// app.listen(0) that never settles on a port fetch would refuse. The OS picks the port at random,
// so a bare listen(0) failed with "bad port" about once in ten full runs.
export async function listen(app) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const server = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    if (!FETCH_BLOCKED_PORTS.has(server.address().port)) return server;
    await new Promise((resolve) => server.close(resolve));
  }
  throw new Error('could not get a port that fetch accepts');
}

// A fake sign-in for the MCP: the token 'good' is a signed-in connection for `as`.
// Every MCP request needs one (#85).
export const MCP_TOKEN = 'good';
export const fakeMcpAuth = (as = did('a')) => ({
  router: (req, res, next) => next(),
  verifyMcpToken: async (token) => (token === MCP_TOKEN ? { did: as, clientId: 'c' } : null),
});
export const SIGNED_IN_MCP_HEADERS = Object.freeze({ ...MCP_HEADERS, authorization: `Bearer ${MCP_TOKEN}` });
