import { suppressedDids } from '../rules/moderation.js';
import { validDid } from '../rules/profile.js';
import { PROJECT, recordRef } from '../rules/projects.js';
import { firstLine, guildName, InvalidGuildRecord, sortSupports, SUPPORTS, supportedPage, validateGroupRecord, validateSupportsRecord } from '../rules/guilds.js';
import { MAX_SUPPORTS } from '../rules/api.js';

// At most this many guilds are listed for one project page.
export const MAX_SUPPORTERS = 50;
const MAX_SUMMARY = 300;

// The project page a query names, as { did, key }, or null when it isn't an
// org.itfti.project at:// URI held by a DID.
export function projectPageRef(uri) {
  const ref = recordRef(uri, PROJECT);
  return ref && validDid(ref.actor) ? { did: ref.actor, key: ref.key } : null;
}

// The guild's name and the first line of its summary, or null when the
// account holds no valid org.itfti.group record.
function guildOf(record) {
  if (!record) return null;
  try {
    validateGroupRecord(record);
  } catch (err) {
    if (err instanceof InvalidGuildRecord) return null;
    throw err;
  }
  return { name: guildName(record), summary: firstLine(record.summary).slice(0, MAX_SUMMARY) };
}

function validEntries(entries) {
  const kept = new Map();
  for (const { key, record, cid } of Array.isArray(entries) ? entries : []) {
    if (typeof key !== 'string' || kept.has(key) || kept.size >= MAX_SUPPORTS) continue;
    try {
      kept.set(key, { key, record: validateSupportsRecord(record), cid: cid ?? null });
    } catch (err) {
      if (!(err instanceof InvalidGuildRecord)) throw err;
    }
  }
  return [...kept.values()];
}

// Holds each account's org.itfti.supports records with its guild record, keyed
// by account like the funding index. An account whose guild record is missing
// or invalid is kept, marked by `guild: null`, and left out of lookups by
// default. Lookups key supports by the project page they name; a support that
// names no project page (no uri, another collection, a handle authority) is
// kept but never found.
export function createSupportsIndex({ store, suppressed = suppressedDids } = {}) {
  const accounts = new Map(); // did -> { did, handle, displayName, guild, entries: [{ key, record, cid }], indexedAt }
  store?.register('supports', accounts);
  const dirty = () => store?.markDirty('supports');
  const touched = new Map();
  let stamp = 0;
  const touch = (did) => touched.set(did, ++stamp);

  // Replaces everything indexed for one account. `group` is the account's
  // org.itfti.group record, or null. No valid supports means removal.
  function upsert({ did, handle, displayName = '', group = null, entries }) {
    touch(did);
    const kept = validEntries(entries);
    if (suppressed.has(did) || !kept.length) {
      remove(did);
      return false;
    }
    accounts.set(did, {
      did, handle, displayName, guild: guildOf(group), entries: kept,
      indexedAt: new Date().toISOString(),
    });
    dirty();
    return true;
  }

  function remove(did) {
    touch(did);
    const had = accounts.delete(did);
    if (had) dirty();
    return had;
  }

  // The guilds that say they support one project page: one entry per account,
  // its ongoing and newest statement, ongoing first then ended, newest first.
  // Null when `uri` doesn't name a project page.
  function byProject(uri, { includeWithoutGuild = false, now = Date.now() } = {}) {
    const page = projectPageRef(uri);
    if (!page) return null;
    if (suppressed.has(page.did)) return { supports: [] };
    const found = [];
    for (const account of accounts.values()) {
      if (suppressed.has(account.did) || (!account.guild && !includeWithoutGuild)) continue;
      const matching = account.entries.filter(({ record }) => {
        const named = supportedPage(record);
        return named?.did === page.did && named.key === page.key;
      });
      if (!matching.length) continue;
      const [best] = sortSupports(matching, now);
      found.push({ key: `at://${account.did}/${SUPPORTS}/${best.key}`, account, record: best.record });
    }
    return {
      supports: sortSupports(found, now).slice(0, MAX_SUPPORTERS).map(({ key, account, record }) => ({
        uri: key, did: account.did, handle: account.handle, displayName: account.displayName ?? '',
        guild: account.guild ? { name: account.guild.name, summary: account.guild.summary } : null,
        record,
      })),
    };
  }

  const dids = () => [...accounts.keys()];
  const version = (did) => touched.get(did) || 0;
  const seq = () => stamp;

  return { upsert, remove, byProject, dids, version, seq };
}
