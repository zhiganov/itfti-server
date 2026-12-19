import { Lexicons } from '@atproto/lexicon';
import group from '../lexicons/org.itfti.group.json' with { type: 'json' };
import supports from '../lexicons/org.itfti.supports.json' with { type: 'json' };
import project from '../lexicons/org.itfti.project.json' with { type: 'json' };
import definitions from '../lexicons/org.itfti.defs.json' with { type: 'json' };
import strongRef from '../lexicons/com.atproto.repo.strongRef.json' with { type: 'json' };
import { evidenceUrl, httpsUrl, validDid } from './profile.js';
import { addressActor, normaliseHandle, validHandle } from './addresses.js';
import { NO_HANDLE } from './account-names.js';
import { parseProjectPath, PROJECT, recordRef, setPageFields, validateProjectRecord, validRkey } from './projects.js';

// A guild held by an ordinary account (itfti-website#162): its org.itfti.group
// record at key "self", and org.itfti.supports records naming the projects it
// supports. Supports are one-sided: the project hasn't agreed to anything.
// This module holds no DOM, so the share function can use it.

export const GROUP = group.id;
export const SUPPORTS = supports.id;
export const GROUP_KEY = 'self';
const lexicons = new Lexicons([group, supports, project, definitions, strongRef]);

// Bound untrusted records before a schema validator walks them. The group's
// fields add up to about 45,000 characters at their limits.
export const MAX_GROUP_CHARS = 64000;
export const MAX_SUPPORTS_CHARS = 16000;

export class InvalidGuildRecord extends Error {}

function validate(collection, record, limit) {
  if (record?.$type !== collection) throw new InvalidGuildRecord('The record has the wrong type.');
  let size;
  try { size = JSON.stringify(record).length; } catch { throw new InvalidGuildRecord('The record is unreadable.'); }
  if (size > limit) throw new InvalidGuildRecord('The record is too large.');
  const checked = lexicons.validate(collection, record);
  // The same words as the project editor's for the fields they share.
  if (!checked.success) {
    throw new InvalidGuildRecord(checked.error.message
      .replace('Record/areas', 'Areas of impact')
      .replace('Record/supportProfile', 'The support link'));
  }
}

export function validateGroupRecord(record) {
  validate(GROUP, record, MAX_GROUP_CHARS);
  try {
    // The same checks as a project page's links, reports and support link.
    if (record.supportProfile) httpsUrl(record.supportProfile, 'The support link');
    for (const entry of record.links || []) httpsUrl(entry.url, 'Guild link');
    for (const report of record.reports || []) {
      evidenceUrl(report.url, 'Report link');
      if (report.statusUrl) httpsUrl(report.statusUrl, 'Report status link');
    }
  } catch (error) {
    throw new InvalidGuildRecord(error.message);
  }
  return record;
}

export function validateSupportsRecord(record) {
  validate(SUPPORTS, record, MAX_SUPPORTS_CHARS);
  if (!record.project.name.trim()) throw new InvalidGuildRecord('The project needs a name.');
  return record;
}

// The guild's own name, or '' when it gives none.
export const guildName = (record) => (typeof record?.name === 'string' ? record.name.trim() : '');

// The project page a supports record names: { did, key, uri }, or null when
// its uri isn't an org.itfti.project record held by a DID, or names another
// account than its did.
export function supportedPage(record) {
  const { uri, did } = record?.project || {};
  const ref = recordRef(uri, PROJECT);
  if (!ref || !validDid(ref.actor) || (did !== undefined && did !== ref.actor)) return null;
  return { did: ref.actor, key: ref.key, uri };
}

// Ended when it says so, or when its period is over.
export function supportEnded(record, now = Date.now()) {
  if (record.status === 'ended') return true;
  const end = Date.parse(record.periodEnd || '');
  return !Number.isNaN(end) && end < now;
}

// Ongoing first, then ended; within each, the newest statement first.
export function sortSupports(entries, now = Date.now()) {
  const created = (entry) => Date.parse(entry.record.createdAt) || 0;
  return [...entries].sort((a, b) => Number(supportEnded(a.record, now)) - Number(supportEnded(b.record, now)) ||
    created(b) - created(a) || String(b.key).localeCompare(String(a.key)));
}

// "Supported by" on a project page (#162, slice 3). Each entry is one guild
// from the index, as api.supportsFor gives it: { did, handle, name }.

// The guild's name, then its @handle, then "Unnamed account".
export const supporterName = ({ name, handle }) => name || (validHandle(handle) ? `@${handle}` : NO_HANDLE);

// The line's pieces: strings, and { did, name } for each guild link. Up to
// three guilds are named; with more, two are named and the rest counted.
// The note "The project hasn’t confirmed this." follows unless every guild is
// the account holding a claimed page, which is the project speaking.
export function supportedByLine(entries, { holder = '', claimed = false } = {}) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const named = (entries.length > 3 ? entries.slice(0, 2) : entries).map((entry) => ({ did: entry.did, name: supporterName(entry) }));
  const rest = entries.length - named.length;
  const parts = ['Supported by '];
  named.forEach((guild, i) => {
    if (i > 0) parts.push(i === named.length - 1 && !rest ? ' and ' : ', ');
    parts.push(guild);
  });
  if (rest) parts.push(` and ${rest} other guilds`);
  parts.push('.');
  return { parts, note: !entries.every((entry) => claimed && entry.did === holder) };
}

// The line as plain text, for tests and screen-reader checks.
export const supportedByText = (line) => line.parts.map((part) => (typeof part === 'string' ? part : part.name)).join('');

const months = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const month = (value) => {
  const time = Date.parse(value || '');
  return Number.isNaN(time) ? '' : months.format(new Date(time));
};

// "Since March 2026" or "March 2026 to June 2026"; '' without a start.
export function supportPeriod(record) {
  const from = month(record.periodStart);
  const until = month(record.periodEnd);
  if (!from) return '';
  return until ? `${from} to ${until}` : `Since ${from}`;
}

// The first non-empty line of a summary.
export function firstLine(text) {
  return typeof text === 'string' ? text.split('\n').map((line) => line.trim()).find(Boolean) || '' : '';
}

export const GUILD_PREFIX = '/guild/';
// Where the guild's holder publishes its theory of change (#178).
export const GUILD_THEORY_EDIT_PATH = '/projects/guild/theory';

// The handle form when the account's handle is known (#163), else the DID form.
export function guildPath(actor) {
  if (!validDid(actor) && !normaliseHandle(actor)) throw new Error('Use a valid ATProto DID or handle.');
  return `${GUILD_PREFIX}${encodeURIComponent(addressActor(actor))}`;
}

// Always the DID form: it keeps working if the handle changes.
export function permanentGuildPath(did) {
  if (!validDid(did)) throw new Error('Use a valid ATProto DID.');
  return `${GUILD_PREFIX}${encodeURIComponent(did)}`;
}

// { did } or { handle } from a guild address, or null when it is incomplete.
export function parseGuildPath(path) {
  if (typeof path !== 'string' || !path.startsWith(GUILD_PREFIX)) return null;
  let actor;
  try { actor = decodeURIComponent(path.slice(GUILD_PREFIX.length)); } catch { return null; }
  if (validDid(actor)) return { did: actor };
  const handle = normaliseHandle(actor);
  return handle ? { handle } : null;
}

export const guildRecordUri = (did) => `at://${did}/${GROUP}/${GROUP_KEY}`;

// One version of a guild's theory of change (#178): /guild/<actor>/toc/<key>,
// as a project's versions are addressed. The handle form when it is known.
export const guildTheoryPath = (actor, key) => `${guildPath(actor)}/toc/${encodeURIComponent(key)}`;

// { did } or { handle }, with theoryKey, from a theory version's address, or
// null for any other address.
export function parseGuildTheoryPath(path) {
  if (typeof path !== 'string' || !path.startsWith(GUILD_PREFIX)) return null;
  const parts = path.slice(GUILD_PREFIX.length).split('/');
  if (parts.length !== 3 || parts[1] !== 'toc') return null;
  let theoryKey;
  try { theoryKey = decodeURIComponent(parts[2]); } catch { return null; }
  const address = parseGuildPath(`${GUILD_PREFIX}${parts[0]}`);
  return address && validRkey(theoryKey) ? { ...address, theoryKey } : null;
}

// Writing a guild (#162, slice 2). These build records from the editors'
// values; api.js validates each again before writing it.

// A problem with one field of the support form, shown under that field.
export class SupportFieldError extends Error {
  constructor(field, message) {
    super(message);
    this.field = field;
  }
}

// The guild record from the editor's fields. An edit keeps every field the
// form doesn't show, and its createdAt.
export function makeGroupRecord(fields, previous = null, now = new Date().toISOString()) {
  const record = {
    ...previous,
    $type: GROUP,
    kind: 'guild',
    createdAt: previous?.createdAt || now,
    ...(previous && { updatedAt: now }),
  };
  const name = fields.name.trim();
  if (name) record.name = name;
  else delete record.name;
  setPageFields(record, fields);
  return validateGroupRecord(record);
}

const MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;
// "2026-03" from a stored date, or '' without one.
export function monthOf(value) {
  const time = Date.parse(value || '');
  return Number.isNaN(time) ? '' : new Date(time).toISOString().slice(0, 7);
}
export const currentMonth = (now = Date.now()) => new Date(now).toISOString().slice(0, 7);
const monthStart = (month) => `${month}-01T00:00:00.000Z`;
// The last moment of a month, so a support "until June" runs to the end of
// June. Anything but a month is passed on for the lexicon to refuse.
function monthEnd(month) {
  if (!MONTH.test(month)) return month;
  const [year, number] = month.split('-').map(Number);
  return new Date(Date.UTC(year, number, 1) - 1).toISOString();
}

// The supports record from the form. Ongoing unless Until is before this
// month, or the support was ended and still has an Until. A month left as it
// was keeps its stored date.
export function makeSupportRecord(values, project, previous = null, now = Date.now()) {
  const since = values.since || '';
  const until = values.until || '';
  if (since && until && MONTH.test(since) && MONTH.test(until) && until < since) throw new SupportFieldError('until', 'Until must be after Since.');
  const stamp = new Date(now).toISOString();
  const record = {
    ...previous,
    $type: SUPPORTS,
    project: { ...project },
    createdAt: previous?.createdAt || stamp,
    ...(previous && { updatedAt: stamp }),
  };
  const covers = (values.covers || '').trim();
  const optional = [
    ['covers', covers],
    ['periodStart', since && (monthOf(previous?.periodStart) === since ? previous.periodStart : monthStart(since))],
    ['periodEnd', until && (monthOf(previous?.periodEnd) === until ? previous.periodEnd : monthEnd(until))],
  ];
  for (const [name, value] of optional) {
    if (value) record[name] = value;
    else delete record[name];
  }
  record.status = until && (previous?.status === 'ended' || until < currentMonth(now)) ? 'ended' : 'ongoing';
  try {
    return validateSupportsRecord(record);
  } catch (error) {
    const field = { covers: 'covers', periodStart: 'since', periodEnd: 'until' }[/^Record\/(\w+)/.exec(error.message)?.[1]];
    throw field ? new SupportFieldError(field, error.message) : error;
  }
}

// "End support": ended, and until the first day of this month unless it
// already ended earlier.
export function endSupportRecord(record, now = Date.now()) {
  const first = monthStart(currentMonth(now));
  const end = Date.parse(record.periodEnd || '');
  return validateSupportsRecord({
    ...record, status: 'ended',
    periodEnd: !Number.isNaN(end) && end < Date.parse(first) ? record.periodEnd : first,
    updatedAt: new Date(now).toISOString(),
  });
}

export const APP_ORIGINS = ['https://app.itfti.org'];

// { actor, key } from a pasted project page link: a full link on one of
// origins, the same without https://, or a path. Null otherwise.
export function projectLinkTarget(input, origins = APP_ORIGINS) {
  let text = String(input || '').trim();
  if (!text) return null;
  if (!text.startsWith('/') && !/^[a-z]+:/i.test(text)) text = `https://${text}`;
  let path = text;
  if (!text.startsWith('/')) {
    let url;
    try { url = new URL(text); } catch { return null; }
    if (!origins.includes(url.origin)) return null;
    path = url.pathname;
  }
  const page = parseProjectPath(path.replace(/\/+$/, ''));
  return page ? { actor: page.actor, key: page.key } : null;
}

// The project a support names, from a project record read at did and key:
// a DID-based uri, so a handle change doesn't break it.
export const supportProjectRef = (did, key, record) => ({ name: record.name, did, uri: `at://${did}/${PROJECT}/${key}` });

// Reads the project page a pasted link names, to check it exists and take
// its name. Answers { ref, page }, or throws a SupportFieldError for the
// project field.
export async function resolveSupportProject(api, input, origins = APP_ORIGINS) {
  const target = projectLinkTarget(input, origins);
  if (!target) throw new SupportFieldError('projectLink', 'This project address is incomplete.');
  let did = target.actor;
  if (!validDid(did)) {
    try { did = await api.resolveDid(did); } catch (error) { throw new SupportFieldError('projectLink', error.message); }
  }
  let found;
  try { found = await api.readProject(did, target.key); } catch { throw new SupportFieldError('projectLink', 'The project could not be read.'); }
  let record;
  try { record = found && validateProjectRecord(PROJECT, found.record); } catch { record = null; }
  if (!record) throw new SupportFieldError('projectLink', 'No published project at this address.');
  return { ref: supportProjectRef(did, target.key, record), page: { did, key: target.key, uri: `at://${did}/${PROJECT}/${target.key}`, record } };
}
