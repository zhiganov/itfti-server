import { createApi, newProjectKey, ProjectWriteError } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import {
  endSupportRecord, guildRecordUri, makeGroupRecord, makeSupportRecord, monthOf,
  resolveSupportProject, sortSupports, SUPPORTS, supportedPage, supportEnded, supportPeriod, validateSupportsRecord,
} from './rules/guilds.js';
import { PROJECT, recordRef, validateProjectRecord } from './rules/projects.js';
import { recordsEqual } from './rules/profile.js';
import { suppressedDids } from './rules/moderation.js';
import { projectNames } from './rules/project-ref.js';
import { diffRecords } from './confirm/diff.js';
import { guardedSession } from './auth/guarded-session.js';
import { guildUrl } from './pageUrls.js';

// A guild held by the signed-in account (itfti-website#162), written through
// the MCP with the app's rules: its org.itfti.group record at key "self", and
// org.itfti.supports records naming the project pages it supports. Supports
// are one-sided. The rules are the vendored rules/guilds.js; the app's
// guild-editor.js draws the forms, so it isn't vendored.
export const GUILD_ACTIONS = new Set(['guild_publish', 'guild_unpublish', 'support_publish', 'support_end', 'support_unpublish']);
export const GUILD_REMOVALS = new Set(['guild_unpublish', 'support_unpublish']);

const uriFor = (did, collection, key) => `at://${did}/${collection}/${key}`;
const changed = () => new ProjectWriteError('This record changed elsewhere. Ask your agent to prepare it again.', { code: 'InvalidSwap' });
const unconfirmed = () => new ProjectWriteError('The account server did not confirm the change. Reload the record before trying again.', { uncertain: true });
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const guildFields = ['name', 'summary', 'areas', 'links', 'supportProfile', 'reports'];
const supportFields = ['project', 'covers', 'since', 'until'];

function allowedFields(value, name, fields) {
  if (!isObject(value)) throw new Error(`${name} must be an object.`);
  for (const key of Object.keys(value)) {
    if (!fields.includes(key)) throw new Error(`${name}: field ${JSON.stringify(key)} is not allowed.`);
  }
}

const text = (value, name) => {
  if (typeof value !== 'string') throw new Error(`${name} must be text.`);
  return value;
};
const list = (value, name, strings = []) => {
  if (!Array.isArray(value) || !value.every((entry) => isObject(entry) && strings.every((field) => typeof entry[field] === 'string'))) {
    throw new Error(`${name} must be a list.`);
  }
  return structuredClone(value);
};

// The guild record from the given fields. An edit keeps every field left out,
// and "" or [] clears an optional one, as project_publish does.
export function guildRecord(changes, previous = null, now = new Date().toISOString()) {
  allowedFields(changes, 'guild', guildFields);
  const has = (name) => Object.hasOwn(changes, name);
  const fields = {
    name: has('name') ? text(changes.name, 'name') : previous?.name || '',
    summary: has('summary') ? text(changes.summary, 'summary') : previous?.summary || '',
    supportProfile: has('supportProfile') ? text(changes.supportProfile, 'supportProfile') : previous?.supportProfile || '',
    links: has('links') ? list(changes.links, 'links', ['label', 'url']) : structuredClone(previous?.links || []),
    reports: has('reports') ? list(changes.reports, 'reports') : structuredClone(previous?.reports || []),
  };
  if (has('areas')) {
    if (!Array.isArray(changes.areas) || !changes.areas.every((area) => typeof area === 'string')) {
      throw new Error('Areas of impact must be an array of strings.');
    }
    fields.areas = changes.areas.map((area) => area.replaceAll('\n', ' ')).join('\n');
  } else {
    fields.areas = (previous?.areas || []).map((area) => area.replaceAll('\n', ' ')).join('\n');
  }
  return makeGroupRecord(fields, previous, now);
}

// A month ("2026-03") as the support form takes it.
const month = (value, name) => {
  if (value === undefined || value === null || value === '') return '';
  if (typeof value !== 'string') throw new Error(`${name} must be a month such as 2025-03.`);
  return value;
};

// The support as its row on the guild page shows it, in words. `name` is the
// project's live name when its page was read (itfti-website#162).
export function supportText(record, now = Date.now(), name = record.project.name) {
  const covers = record.covers?.trim();
  return {
    project: name,
    covers: covers ? `Covers: ${covers}` : null,
    period: supportPeriod(record) || null,
    ended: supportEnded(record, now),
  };
}

export function createGuilds({ api = createApi(guardFetcher()), now = () => Date.now(), newKey = newProjectKey, suppressed = suppressedDids } = {}) {
  const time = () => {
    const value = now();
    return typeof value === 'number' ? value : Date.parse(value);
  };
  const stamp = () => new Date(time()).toISOString();

  // The project page a support points at, read for its preview: { did, key,
  // record }, or null when it can't be read or isn't shown by ItFtI.
  async function readPage(record) {
    const page = supportedPage(record);
    if (!page || suppressed.has(page.did)) return null;
    try {
      const found = await api.readProject(page.did, page.key);
      return found ? { did: page.did, key: page.key, uri: page.uri, record: validateProjectRecord(PROJECT, found.record) } : null;
    } catch {
      return null;
    }
  }

  // The project a support names, from an at:// URI or an app link, in handle
  // or DID form. Stored by DID: { ref, page }.
  async function resolveProject(input) {
    if (typeof input !== 'string') throw new Error('This project address is incomplete.');
    const ref = recordRef(input.trim(), PROJECT);
    const link = ref ? `/project/${encodeURIComponent(ref.actor)}/${encodeURIComponent(ref.key)}` : input;
    try {
      return await resolveSupportProject(api, link);
    } catch (error) {
      throw new Error(error.message);
    }
  }

  async function readSupport(did, key) {
    if (typeof key !== 'string') throw new Error('Use a valid record key.');
    return api.readSupport(did, key);
  }

  // The guild and its supports for any account, as its guild page shows them.
  async function read(did) {
    if (suppressed.has(did)) return { guild: null, supports: [] };
    const [group, entries] = await Promise.all([api.readGroup(did), api.listSupports(did)]);
    const at = time();
    const nameOf = projectNames(api);
    const sorted = sortSupports(entries, at);
    const names = await Promise.all(sorted.map(({ record }) => nameOf(record.project)));
    return {
      guild: group.record ? { uri: guildRecordUri(did), cid: group.cid, record: group.record } : null,
      supports: sorted.map(({ key, cid, record }, index) => ({
        key, uri: uriFor(did, SUPPORTS, key), cid, record, shown: supportText(record, at, names[index]),
      })),
    };
  }

  // A new guild, or an edit of the one at "self". Swaps on the CID read now.
  async function preparePublish(did, { guild }) {
    const current = await api.readGroup(did);
    const record = guildRecord(guild, current.record, stamp());
    return {
      expectedCid: current.cid ?? null,
      candidate: { kind: 'guild', group: record, current: current.record, diff: diffRecords(current.record, record) },
    };
  }

  async function prepareRemoval(did, expectedCid) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('Use the entry’s current expectedCid.');
    const current = await api.readGroup(did);
    if (!current.record || current.cid !== expectedCid) throw changed();
    return { expectedCid, candidate: { kind: 'guild', group: null, current: current.record, diff: [] } };
  }

  const supportCandidate = (key, record, current, page) => ({
    kind: 'support', supportKey: key, support: record, current,
    projectUri: (record ?? current).project.uri ?? null,
    page: page ? { did: page.did, key: page.key, record: page.record } : null,
    diff: record ? diffRecords(current, record) : [],
  });

  async function currentSupport(did, key, expectedCid) {
    if (typeof expectedCid !== 'string' || !expectedCid || expectedCid.length > 200) throw new Error('An edit needs the entry’s current expectedCid.');
    const current = await readSupport(did, key);
    if (!current || current.cid !== expectedCid) throw changed();
    return current;
  }

  // A new support for a project page, or an edit of `key` at `expectedCid`:
  // an edit keeps the fields left out, and "" clears one.
  async function prepareSupport(did, { support, key, expectedCid }) {
    allowedFields(support, 'support', supportFields);
    const current = key !== undefined ? await currentSupport(did, key, expectedCid) : null;
    const has = (name) => Object.hasOwn(support, name);
    let ref;
    let page = null;
    if (has('project') || !current) {
      const resolved = await resolveProject(support.project);
      ref = resolved.ref;
      page = resolved.page;
    } else {
      ref = current.record.project;
      page = await readPage(current.record);
    }
    const values = {
      covers: has('covers') ? text(support.covers ?? '', 'covers') : current?.record.covers || '',
      since: has('since') ? month(support.since, 'since') : monthOf(current?.record.periodStart),
      until: has('until') ? month(support.until, 'until') : monthOf(current?.record.periodEnd),
    };
    let record;
    try {
      record = makeSupportRecord(values, ref, current?.record ?? null, time());
    } catch (error) {
      throw new Error(error.message);
    }
    return { expectedCid: current?.cid ?? null, candidate: supportCandidate(key ?? newKey(), record, current?.record ?? null, page) };
  }

  // Ended, until the first day of this month unless it already ended earlier.
  async function prepareEnd(did, key, expectedCid) {
    const current = await currentSupport(did, key, expectedCid);
    const record = endSupportRecord(current.record, time());
    return { expectedCid, candidate: supportCandidate(key, record, current.record, await readPage(current.record)) };
  }

  async function prepareSupportRemoval(did, key, expectedCid) {
    const current = await currentSupport(did, key, expectedCid);
    return { expectedCid, candidate: supportCandidate(key, null, current.record, await readPage(current.record)) };
  }

  async function assertCurrent(did, action, candidate, expectedCid) {
    if (candidate.kind === 'guild') {
      const found = await api.readGroup(did);
      if ((found.cid ?? null) !== expectedCid) throw changed();
      return;
    }
    const found = await readSupport(did, candidate.supportKey);
    if ((found?.cid ?? null) !== expectedCid) throw changed();
  }

  const publicUrl = (did) => guildUrl(did);

  async function publish(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    if (candidate.kind === 'guild') {
      const written = await api.putGroup(writer, candidate.group, { swapCid: expectedCid });
      const found = await api.readGroup(did);
      if (found.cid !== written.cid || !recordsEqual(found.record, candidate.group)) throw unconfirmed();
      return { status: 'approved', uris: [guildRecordUri(did)], publicUrl: publicUrl(did) };
    }
    validateSupportsRecord(candidate.support);
    const written = expectedCid
      ? await api.putSupport(writer, candidate.supportKey, candidate.support, expectedCid)
      : await api.createSupport(writer, candidate.support, candidate.supportKey);
    const found = await readSupport(did, candidate.supportKey);
    if (!found || found.cid !== written.cid || !recordsEqual(found.record, candidate.support)) throw unconfirmed();
    return { status: 'approved', uris: [uriFor(did, SUPPORTS, candidate.supportKey)], publicUrl: publicUrl(did) };
  }

  async function remove(session, action, candidate, expectedCid, { canWrite = () => true } = {}) {
    const did = session.sub;
    const writer = guardedSession(session, canWrite);
    await assertCurrent(did, action, candidate, expectedCid);
    if (!canWrite()) throw new Error('This confirmation ended before the write.');
    if (candidate.kind === 'guild') {
      await api.deleteGroup(writer, expectedCid);
      if ((await api.readGroup(did)).record) throw unconfirmed();
      return { status: 'approved', uris: [guildRecordUri(did)] };
    }
    await api.deleteSupport(writer, candidate.supportKey, expectedCid);
    if (await readSupport(did, candidate.supportKey)) throw unconfirmed();
    return { status: 'approved', uris: [uriFor(did, SUPPORTS, candidate.supportKey)], publicUrl: publicUrl(did) };
  }

  // A handle (with or without @) or a DID.
  const resolve = (actor) => api.resolveDid(actor);

  return {
    resolve, read, preparePublish, prepareRemoval, prepareSupport, prepareEnd, prepareSupportRemoval,
    assertCurrent, publish, remove,
  };
}
