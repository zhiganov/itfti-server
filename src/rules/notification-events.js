import { contributorHidden, suppressedDids } from './moderation.js';
import { PROJECT, projectPageHolder, recordRef, THEORY } from './projects.js';
import { handoversFor } from './handovers.js';
import { partsByProject } from './contributions.js';

// What involves an account, read from the public index and its own records,
// as plain data: no words and no page elements. Notifications draws these;
// itfti-server can read the same list. Each event has a group (what it asks
// of the account), a stable key, a time and a type with the records it is
// about. Groups: 'step' (waiting for you), 'others' (waiting for someone
// else, never new), 'claims' (people who say they worked on your projects),
// 'listed' and 'named'.

const updated = (record) => {
  const value = Date.parse(record?.updatedAt || record?.createdAt || '');
  return Number.isNaN(value) ? 0 : value;
};

// One key per page and person, not per record: someone a holder dismissed
// doesn't come back by publishing their part again (itfti-server#103).
export const claimKey = (projectUri, did) => `claim:${projectUri}:${did}`;

// `dismissed` holds claim keys this device hid; those events are left out.
export async function notificationEvents(api, did, { dismissed = new Set() } = {}) {
  const own = await api.listProjects(did);
  const live = own.filter(({ record }) => !record.movedTo && record.name);
  const [handovers, named, listing, theories, parts, claims] = await Promise.all([
    handoversFor(api, did, own), api.projectsWhere({ contributor: did }), api.projectsWhere({ readingsBy: did }), api.listTheories(did),
    api.listContributions(did).catch(() => []),
    // Only an account holding a page can be told someone worked on it. The
    // list is optional: if the index can't be read, the rest still shows.
    live.length ? api.contributionsFor(did).catch(() => null) : [],
  ]);
  // The list is optional, but a failed read isn't the same as nobody: the
  // caller can say so (events.claimsUnavailable).
  const claimsUnavailable = claims === null;
  const confirmed = partsByProject(parts);
  const titles = new Map(theories.map(({ key, record }) => [`at://${did}/${THEORY}/${key}`, record.title]));
  const events = [];
  for (const entry of handovers.offers) {
    events.push({ type: 'offer', group: entry.mine ? 'others' : 'step', key: `offer:${entry.uri}${entry.mine ? ':started' : ''}`, at: updated(entry.record), offer: entry });
  }
  for (const entry of handovers.waiting) {
    events.push({ type: 'waiting', group: 'step', key: `waiting:${entry.page.uri}`, at: updated(entry.page.record), handover: entry });
  }
  for (const entry of handovers.pending) {
    const handle = await projectPageHolder(api, entry.record.offeredTo).then((holder) => holder.handle).catch(() => '');
    events.push({ type: 'pending', group: 'others', key: `pending:${entry.key}:${entry.record.offeredTo}`, at: updated(entry.record), page: entry, offeredToHandle: handle });
  }
  for (const entry of named) {
    if (entry.did === did || entry.record.movedTo || !entry.record.name || suppressedDids.has(entry.did)
      || contributorHidden(entry.uri, did)) continue;
    events.push({ type: 'named', group: 'named', key: `named:${entry.uri}`, at: updated(entry.record), project: entry, confirmed: confirmed.has(entry.uri) });
  }
  // Other projects that list a reconstruction this account wrote.
  for (const entry of listing) {
    if (entry.did === did || entry.record.movedTo || !entry.record.name || suppressedDids.has(entry.did)) continue;
    for (const ref of entry.record.readings.filter(({ uri }) => uri.startsWith(`at://${did}/${THEORY}/`))) {
      events.push({
        type: 'listed', group: 'listed', key: `listed:${entry.uri}:${ref.uri}`, at: updated(entry.record),
        project: entry, reconstruction: { uri: ref.uri, title: titles.get(ref.uri) || '' },
      });
    }
  }
  // People who published a part pointing at a page this account holds, which
  // the live page doesn't name yet (#202). The index can lag, so each is
  // checked against the page as the account server has it now.
  const pages = new Map(live.map((entry) => [`at://${did}/${PROJECT}/${entry.key}`, entry]));
  const shown = new Set();
  for (const claim of claims ?? []) {
    const page = pages.get(claim.projectUri);
    const key = claimKey(claim.projectUri, claim.did);
    if (!page || recordRef(claim.projectUri, PROJECT)?.actor !== did || claim.did === did || shown.has(key) || dismissed.has(key)) continue;
    if (suppressedDids.has(claim.did) || contributorHidden(claim.projectUri, claim.did)) continue;
    if (Array.isArray(page.record.contributors) && page.record.contributors.includes(claim.did)) continue;
    shown.add(key);
    events.push({
      type: 'claim', group: 'claims', key, at: updated(claim.record),
      person: { did: claim.did, handle: claim.handle, displayName: claim.displayName },
      project: { did, key: page.key, uri: claim.projectUri, record: page.record },
      contribution: { uri: claim.uri, record: claim.record },
    });
  }
  const sorted = events.sort((a, b) => b.at - a.at);
  if (claimsUnavailable) sorted.claimsUnavailable = true;
  return sorted;
}
