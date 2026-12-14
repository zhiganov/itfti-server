import { Lexicons } from '@atproto/lexicon';
import schema from '../lexicons/org.itfti.profile.json' with { type: 'json' };
import { COLLECTION, RECORD_KEY } from './config.js';
import { addressActor, normaliseHandle } from './addresses.js';

const lexicons = new Lexicons([schema]);
export const PROVENANCE = ['self-report', 'ai-assisted', 'peer-review', 'independent-evaluation'];
export const REPORT_STATES = ['current', 'corrected', 'out-of-date', 'withdrawn'];
// Display labels follow ItF's impact badge contract, so a report reads the same on a profile and on its card.
const PROVENANCE_LABELS = {
  'self-report': 'self-reported',
  'ai-assisted': 'AI-assisted',
  'peer-review': 'peer-reviewed',
  'independent-evaluation': 'independently evaluated',
};
export const provenanceLabel = (value) => PROVENANCE_LABELS[value] || String(value).replaceAll('-', ' ');
export const stateLabel = (value) => String(value).replaceAll('-', ' ');
// Readers must see these states before following the report link.
export const flaggedState = (value) => ['withdrawn', 'corrected'].includes(value);
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
export const graphemes = (text) => [...segmenter.segment(text)].length;

export function normaliseArea(area) {
  return area.normalize('NFC').trim().replace(/\s+/g, ' ').toLowerCase();
}

export function httpsUrl(value, label = 'Link') {
  if (typeof value !== 'string' || value.length > 2048) throw new Error(`${label} must be an HTTPS URL of at most 2,048 characters.`);
  const supportLink = label === 'The support link';
  let url;
  try { url = new URL(value); } catch {
    throw new Error(supportLink ? 'The support link must start with https://' : `${label} must be a complete HTTPS URL.`);
  }
  if (supportLink && url.protocol !== 'https:') throw new Error('The support link must start with https://');
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error(`${label} must use HTTPS without a username or password.`);
  return url.href;
}

// Evidence can also be a public ATProto record, addressed through its
// author's DID so a handle change doesn't break it: at://did/collection/rkey.
const AT_RECORD = /^at:\/\/(did:[a-z]+:[a-zA-Z0-9._:%-]+)\/([a-zA-Z][a-zA-Z0-9-]*(?:\.[a-zA-Z0-9-]+){2,})\/([a-zA-Z0-9.~_:-]{1,512})$/;

export function atRecord(value) {
  if (typeof value !== 'string' || value.length > 2048) return null;
  const match = AT_RECORD.exec(value);
  if (!match || !validDid(match[1]) || ['.', '..'].includes(match[3])) return null;
  return { did: match[1], collection: match[2], rkey: match[3] };
}

// A web link or the at:// address of a public record.
export function evidenceUrl(value, label = 'Link') {
  if (typeof value === 'string' && value.startsWith('at://')) {
    if (!atRecord(value)) throw new Error('We couldn’t find that record. Check the link and try again.');
    return value;
  }
  return httpsUrl(value, label);
}

// Where a reader can open a record in a browser: its own site for the
// types ItFtI knows, otherwise a public record viewer.
export function recordWebUrl(value) {
  const record = atRecord(value);
  if (!record) return null;
  const { did, collection, rkey } = record;
  if (collection === 'app.bsky.feed.post') return `https://bsky.app/profile/${did}/post/${encodeURIComponent(rkey)}`;
  if (collection === 'community.lexicon.calendar.event') return `https://smokesignal.events/${did}/${encodeURIComponent(rkey)}`;
  return `https://pdsls.dev/at://${did}/${collection}/${encodeURIComponent(rkey)}`;
}

export function validDid(value) {
  if (typeof value !== 'string' || value.length > 2048) return false;
  if (/^did:plc:[a-z2-7]{24}$/.test(value)) return true;
  if (!value.startsWith('did:web:')) return false;
  try {
    const parts = value.slice(8).split(':').map(decodeURIComponent);
    const host = new URL(`https://${parts[0]}`);
    return host.origin === `https://${parts[0]}` && !host.username && !host.password &&
      parts.slice(1).every((part) => /^[a-zA-Z0-9._~-]+$/.test(part) && !['.', '..'].includes(part));
  } catch { return false; }
}

export function recordUri(did) {
  if (!validDid(did)) throw new Error('Use a valid ATProto DID.');
  return `at://${did}/${COLLECTION}/${RECORD_KEY}`;
}

export const PROFILE_PREFIX = '/profile/';

// The handle form when the account's handle is known (#163), else the DID form.
// A handle may be given directly.
export function profilePath(actor) {
  if (!validDid(actor) && !normaliseHandle(actor)) throw new Error('Use a valid ATProto DID or handle.');
  return `${PROFILE_PREFIX}${encodeURIComponent(addressActor(actor))}`;
}

// Always the DID form: it keeps working if the handle changes.
export function permanentProfilePath(did) {
  if (!validDid(did)) throw new Error('Use a valid ATProto DID.');
  return `${PROFILE_PREFIX}${encodeURIComponent(did)}`;
}

// { did } or { handle } from a profile address, or null when it is incomplete.
export function parseProfilePath(path) {
  if (typeof path !== 'string' || !path.startsWith(PROFILE_PREFIX)) return null;
  let actor;
  try { actor = decodeURIComponent(path.slice(PROFILE_PREFIX.length)); } catch { return null; }
  if (validDid(actor)) return { did: actor };
  const handle = normaliseHandle(actor);
  return handle ? { handle } : null;
}

export function validateRecord(record) {
  if (!record || record.$type !== COLLECTION) throw new Error('This is not an ItFtI profile record.');
  // Bound inputs before sending untrusted content through a schema validator.
  if (JSON.stringify(record).length > 48000) throw new Error('The profile record is too large.');
  const checked = lexicons.validate(COLLECTION, record);
  if (!checked.success) throw new Error(`Check the profile fields: ${checked.error.message.replace('Record/supportProfile', 'The support link')}`);
  if (!record.summary.trim()) throw new Error('Describe your work before publishing.');
  for (const [key, label] of [['supportProfile', 'The support link'], ['badge', 'Impact card']]) {
    if (record[key] !== undefined) httpsUrl(record[key], label);
  }
  for (const report of record.reports || []) {
    httpsUrl(report.url, 'Report link');
    if (!report.id.trim() || !report.revision.trim()) throw new Error('Each report needs an ID and a revision.');
    if (report.statusUrl) httpsUrl(report.statusUrl, 'Report status');
    if (!PROVENANCE.includes(report.provenance) || !REPORT_STATES.includes(report.state)) {
      throw new Error('Choose a supported report basis and status.');
    }
  }
  return record;
}

export function makeRecord(fields, previous = null, now = new Date().toISOString()) {
  const record = {
    // Preserve fields written by compatible clients, rather than discard them on edit.
    ...(previous || {}),
    $type: COLLECTION,
    summary: fields.summary.trim(),
    createdAt: previous?.createdAt || now,
    ...(previous ? { updatedAt: now } : {}),
  };
  for (const name of ['supportProfile', 'badge']) {
    const value = fields[name]?.trim();
    if (value) record[name] = httpsUrl(value, name === 'badge' ? 'Impact card' : 'The support link');
    else delete record[name];
  }
  const areaTags = fields.areas.split('\n').map(normaliseArea);
  const areas = [...new Set(areaTags.filter(Boolean))];
  if (areas.length) record.areas = areas;
  else delete record.areas;
  const reports = (fields.reports || []).map((report) =>
    Object.fromEntries(Object.entries(report).map(([key, val]) => [key, typeof val === 'string' ? val.trim() : val]).filter(([, val]) => val))
  );
  if (reports.length) record.reports = reports;
  else delete record.reports;
  return validateRecord(record);
}

export function recordsEqual(left, right) {
  const canonical = (value) => {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
    }
    return value;
  };
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}
