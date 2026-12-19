import { Lexicons } from '@atproto/lexicon';
import project from '../lexicons/org.itfti.project.json' with { type: 'json' };
import theory from '../lexicons/org.itfti.theoryOfChange.json' with { type: 'json' };
import definitions from '../lexicons/org.itfti.defs.json' with { type: 'json' };
import strongRef from '../lexicons/com.atproto.repo.strongRef.json' with { type: 'json' };
import funding from '../lexicons/org.itfti.funding.json' with { type: 'json' };
import contribution from '../lexicons/org.itfti.contribution.json' with { type: 'json' };
import group from '../lexicons/org.itfti.group.json' with { type: 'json' };
import { evidenceUrl, httpsUrl, normaliseArea, validDid } from './profile.js';
import { addressActor, normaliseHandle } from './addresses.js';
import { tocToText } from './toc-mermaid.mjs';
import { accountName, handleOf, NO_HANDLE } from './account-names.js';

export const PROJECT = project.id;
export const THEORY = theory.id;
export const FUNDING = funding.id;
export const CONTRIBUTION = contribution.id;
const lexicons = new Lexicons([project, theory, definitions, strongRef, funding, contribution]);

// What a page shows: a stated theory anywhere, a reconstruction only on an
// unclaimed page. Stated theories published on unclaimed pages before
// allowsNewTheory existed keep showing (Artem, 2026-12-12).
export function allowsTheoryView(view, project) {
  return view === 'stated' || (view === 'inferred' && project?.unclaimed === true);
}

// What may be published now: a page's own theory only on a page its account
// runs, a reconstruction only on a page for a project it doesn't run.
export function allowsNewTheory(view, project) {
  return project?.unclaimed === true ? view === 'inferred' : view === 'stated';
}

export const STATED_ON_UNCLAIMED = 'This page says you don’t run the project, so its theory of change must be your reconstruction. This draft says it’s the project’s own.';
// A guild's theory of change points at its org.itfti.group record at key
// "self" (#178). It is always the guild's own: no reconstructions for guilds.
export const GUILD_SUBJECT = group.id;
export const guildSubject = (uri) => recordRef(uri, GUILD_SUBJECT);
export const INFERRED_ON_GUILD = 'A guild page shows only the guild’s own theory of change. This draft has a reconstructed theory of change.';

export const INFERRED_ON_CLAIMED = 'Use a stated theory of change on your project page. This draft has a reconstructed theory of change.';

// The theory versions that belong to a page, whatever it shows: what the
// holder can remove or leave behind in a handover.
export const theoriesForPage = (theories, projectUri) => theories.filter(({ record }) => record.project?.uri === projectUri);

export const validRkey = (key) => typeof key === 'string' &&
  /^[a-zA-Z0-9.~_:-]{1,512}$/.test(key) && key !== '.' && key !== '..';

export function recordRef(uri, collection) {
  if (typeof uri !== 'string') return null;
  const match = /^at:\/\/([^/]+)\/([^/]+)\/([^/]+)$/.exec(uri);
  if (!match || match[2] !== collection || !validRkey(match[3])) return null;
  return { actor: match[1], key: match[3] };
}

function pagePath(actor, key, theoryKey) {
  const path = `/project/${encodeURIComponent(actor)}/${encodeURIComponent(key)}`;
  return theoryKey ? `${path}/toc/${encodeURIComponent(theoryKey)}` : path;
}

// The handle form when the account's handle is known (#163), else the DID form.
export const projectPath = (actor, key, theoryKey) => pagePath(addressActor(actor), key, theoryKey);

// Always the DID form: it keeps working if the handle changes.
export function permanentProjectPath(did, key, theoryKey) {
  if (!validDid(did)) throw new Error('Use a valid ATProto DID.');
  return pagePath(did, key, theoryKey);
}

// actor is a DID or a handle (lowercase, without "@"), as in the address.
export function parseProjectPath(path) {
  if (!path.startsWith('/project/')) return null;
  try {
    const [, , rawActor, key, segment, theoryKey, ...extra] = path.split('/').map(decodeURIComponent);
    const actor = validDid(rawActor) ? rawActor : normaliseHandle(rawActor);
    if (!actor || !validRkey(key) || extra.length ||
      (segment !== undefined && (segment !== 'toc' || !validRkey(theoryKey)))) return null;
    return { actor, key, theoryKey };
  } catch {
    return null;
  }
}

export async function projectPageHolder(api, did) {
  const identity = await api.readIdentity(did).catch(() => null);
  const handle = handleOf(identity);
  const name = accountName(identity);
  return {
    did,
    name,
    // "Name (@handle)": a display name alone can be anything (itfti-website#147).
    label: handle && name !== handle ? `${name} (${handle})` : name,
    handle: handle || NO_HANDLE,
    url: `https://bsky.app/profile/${encodeURIComponent(handle ? handle.slice(1) : did)}`,
  };
}

export class InvalidProjectRecord extends Error {}

// A handover is complete only when all three records agree: the holder offered
// the page to the new account, the new page names the old one, and the old page
// points to the new one. Before the holder confirms, movedTo is still missing.
export function handoverAgrees(oldUri, oldRecord, newUri, newRecord, { confirmed = true } = {}) {
  const newActor = recordRef(newUri, PROJECT)?.actor;
  if (!newActor || newRecord?.movedFrom !== oldUri) return false;
  return confirmed ? oldRecord?.movedTo === newUri : oldRecord?.offeredTo === newActor && !oldRecord.movedTo;
}

// The fields a project page and a guild share, from the editor's form values:
// each trimmed, and left out of the record when empty.
export function setPageFields(record, fields) {
  const optional = {
    summary: fields.summary.trim(), supportProfile: fields.supportProfile.trim(),
    areas: [...new Set(fields.areas.split('\n').map(normaliseArea).filter(Boolean))],
    links: fields.links.map((entry) => ({ ...entry, label: entry.label.trim(), url: entry.url.trim() })),
    reports: fields.reports.map((entry) => Object.fromEntries(Object.entries(entry)
      .map(([name, value]) => [name, typeof value === 'string' ? value.trim() : value])
      .filter(([, value]) => value !== ''))),
  };
  for (const [name, value] of Object.entries(optional)) {
    if (value.length > 0) record[name] = value;
    else delete record[name];
  }
  return record;
}

export function validateProjectRecord(collection, record) {
  try {
    if (record?.$type !== collection) throw new Error('The record has the wrong type.');
    if (collection === PROJECT && typeof record.name === 'string' && !record.name.trim()) throw new Error('Enter a project name.');
    const checked = lexicons.validate(collection, record);
    if (!checked.success) {
      const message = checked.error.message
        .replace('Record/areas', 'Areas of impact')
        .replace('Record/supportProfile', 'The support link');
      throw new Error(collection === FUNDING ? message.replace(/^Record\//, '').replace(/^Record /, 'The entry ') : message);
    }
    if (collection === PROJECT) {
      if (record.movedTo && !recordRef(record.movedTo, PROJECT)) throw new Error('The replacement project address is invalid.');
      if (record.movedFrom && !recordRef(record.movedFrom, PROJECT)) throw new Error('The address of the page this one started from is invalid.');
      if (record.supportProfile) httpsUrl(record.supportProfile, 'The support link');
      for (const entry of record.links || []) httpsUrl(entry.url, 'Project link');
      for (const report of record.reports || []) {
        evidenceUrl(report.url, 'Report link');
        if (report.statusUrl) httpsUrl(report.statusUrl, 'Report status link');
      }
    } else if (collection === FUNDING) {
      if (!recordRef(record.project, PROJECT)) throw new Error('The funding record must point to a project.');
      httpsUrl(record.funder.website, "The funder's website");
      if (record.funder.funderFile) httpsUrl(record.funder.funderFile, "The funder's file");
      if (record.evidence) evidenceUrl(record.evidence, 'The evidence link');
      if (record.amount && !/^[A-Z]{3}$/.test(record.amount.currency)) throw new Error('Write the currency as a three-letter code, such as GBP.');
    } else if (collection === CONTRIBUTION) {
      if (!record.role.trim()) throw new Error('Say what you did.');
      // A part that names a public project page points at it by address.
      if (record.project?.uri?.startsWith('at://') && !recordRef(record.project.uri, PROJECT)) throw new Error('The project address is invalid.');
      for (const url of record.links || []) evidenceUrl(url, 'Link');
      if (record.periodStart && record.periodEnd && Date.parse(record.periodEnd) < Date.parse(record.periodStart)) throw new Error('Until must be after From.');
    } else {
      const guild = guildSubject(record.project.uri);
      if (guild && guild.key !== 'self') throw new Error('The guild address is invalid.');
      if (guild && record.view !== 'stated') throw new Error(INFERRED_ON_GUILD);
      // Lexicon validation checks the fields; the generator checks the graph.
      tocToText(record);
    }
    return record;
  } catch (error) {
    throw new InvalidProjectRecord(error.message);
  }
}

// A funding record counts for a project only when the same account holds both.
export function fundingForProject(entries, projectUri) {
  const holder = recordRef(projectUri, PROJECT)?.actor;
  return entries.filter(({ record }) => record.project === projectUri && recordRef(record.project, PROJECT)?.actor === holder);
}

// Newest first: by year, then when the entry was written.
export function sortFunding(entries) {
  return [...entries].sort((a, b) => (b.record.year ?? 0) - (a.record.year ?? 0) ||
    Date.parse(b.record.createdAt) - Date.parse(a.record.createdAt) || b.key.localeCompare(a.key));
}

// A funder is known by its https website host, lowercased and without "www.",
// as the public index keys it.
export function funderHost(website) {
  try {
    const url = new URL(website);
    return url.protocol === 'https:' ? url.hostname.toLowerCase().replace(/^www\./, '') : '';
  } catch {
    return '';
  }
}

export const FUNDER_PREFIX = '/funder/';
export const funderPath = (host) => `${FUNDER_PREFIX}${encodeURIComponent(host)}`;
