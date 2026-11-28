// Shared fakes for the index tests. Every DID here is fictional.
export const did = (letter) => `did:plc:${letter.repeat(24)}`;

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

export function entry(letter, { handle, summary = 'Fictional repair work.', areas = [], createdAt = '2026-01-01T00:00:00Z', updatedAt } = {}) {
  const record = { $type: 'org.itfti.profile', summary, createdAt, areas };
  if (updatedAt) record.updatedAt = updatedAt;
  return { did: did(letter), handle: handle || `${letter}.example.test`, record, cid: `cid-${letter}` };
}
