import { el } from './dom.js';
import { PROJECT, recordRef } from './projects.js';
import { contributorHidden, suppressedDids } from './moderation.js';

// A person's own account of their part in a project (org.itfti.contribution).
// A project page that names them, plus their part pointing at that page, is
// what the app calls confirmed.
export const CONTRIBUTIONS_PATH = '/contributions';
export const KINDS = ['code', 'docs', 'maintenance', 'coordination', 'facilitation', 'care', 'research', 'design', 'other'];
export const STATUSES = { ongoing: 'Still doing it', done: 'Done', historical: 'Some time ago' };

const months = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const month = (value) => {
  const time = Date.parse(value || '');
  return Number.isNaN(time) ? '' : months.format(new Date(time));
};

export const confirmPath = (projectUri, { remove = false } = {}) =>
  `${CONTRIBUTIONS_PATH}/new?project=${encodeURIComponent(projectUri)}${remove ? '&remove=1' : ''}`;

// The project page a part points at, if it points at one.
export const partProject = (record) => recordRef(record?.project?.uri, PROJECT) ? record.project.uri : '';

// Parts by project address, from a list of a person's contribution records.
// Where a part for this project page shows, for the account that wrote it:
// 'hidden' (ItFtI doesn't show them there), 'moved', 'confirmed' (the page
// names them) or 'other' (on their profile only). Profile and editor agree.
export function partPlacement(project, did) {
  if (suppressedDids.has(project.did) || contributorHidden(project.uri, did)) return 'hidden';
  if (project.record?.movedTo) return 'moved';
  if (project.did !== did && Array.isArray(project.record?.contributors) && project.record.contributors.includes(did)) return 'confirmed';
  return 'other';
}

export function partsByProject(parts) {
  const found = new Map();
  for (const part of parts) {
    const uri = partProject(part.record);
    if (uri && !found.has(uri)) found.set(uri, part);
  }
  return found;
}

// "Code · Done · March 2025 to June 2025", from what the record holds.
export function partDetails(record) {
  const from = month(record.periodStart);
  const until = month(record.periodEnd);
  const period = from && until ? `${from} to ${until}` : from ? `From ${from}` : until ? `Until ${until}` : '';
  return [record.kind && record.kind[0].toUpperCase() + record.kind.slice(1), STATUSES[record.status] || '', period].filter(Boolean).join(' · ');
}

// The confirmed part is the row's main line, with what kind, how it stands and when under it.
export function confirmedLine(record) {
  return [
    el('p', { className: 'contribution-confirmed' }, `Confirmed: ${record.role}`),
    partDetails(record) && el('p', { className: 'hint' }, partDetails(record)),
  ];
}
