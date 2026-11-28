// Local helper (not vendored): mirrors fieldsFrom in the app's main.js.
export function fieldsFrom(record) {
  return {
    summary: record?.summary || '',
    areas: (record?.areas || []).join('\n'),
    supportProfile: record?.supportProfile || '',
    badge: record?.badge || '',
    reports: structuredClone(record?.reports || []),
  };
}
