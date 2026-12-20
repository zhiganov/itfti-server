import { createApi } from './rules/api.js';
import { guardFetcher } from './atproto/safeFetch.js';
import { APP_ORIGIN } from './rules/config.js';
import { accountName, handleOf } from './rules/account-names.js';
import { confirmPath } from './rules/contributions.js';
import { notificationEvents } from './rules/notification-events.js';
import { permanentProfileUrl, projectUrl } from './pageUrls.js';

// What involves the signed-in account, as the app's Notifications page shows
// it (itfti-website app/src/notifications.js), read with the vendored data
// function. That page draws its rows with page elements, so it isn't vendored:
// its group names and sentences are repeated here and kept in step by hand.
// Nothing here is kept per device: no seen marks and no dismissed rows.

export const GROUPS = [
  ['step', 'Waiting for you', null],
  ['others', 'Waiting for someone else', 'Nothing to do yet.'],
  ['claims', 'People who say they worked on your projects', 'Each person published this from their own account. Your page doesn’t name them yet.'],
  ['listed', 'Projects that list your reconstruction', null],
  ['named', 'Projects that name you', null],
];
export const EMPTY = 'Nothing needs you right now.';
export const NOTE = 'This list comes from the public project index, so a change can take a few minutes to show.';
export const CLAIMS_UNAVAILABLE = 'Couldn’t load people who say they worked on your projects.';
export const UNAVAILABLE = 'Couldn’t load. Your projects are unchanged.';

const dates = new Intl.DateTimeFormat('en-GB', { dateStyle: 'long', timeZone: 'UTC' });
const editorUrl = (key) => `${APP_ORIGIN}/projects/edit/${key ? encodeURIComponent(key) : 'new'}`;
const pageLink = (entry, text = entry.record.name) => ({ text, url: projectUrl(entry.did, entry.key, entry.handle) });

// "Name (@handle)", or whichever of the two the account has (madeBy in the app).
function madeBy(entry) {
  const name = entry.displayName?.trim();
  const handle = handleOf(entry);
  return name && handle ? `${name} (${handle})` : accountName(entry);
}

// One event as the app words it: the sentence, the links in it, any badge,
// and the step it offers as an app address. As eventRow and the handover rows.
function eventRow(event, own = {}) {
  switch (event.type) {
    case 'offer': {
      const entry = event.offer;
      if (entry.mine) {
        return {
          text: `${entry.record.name}, offered by ${accountName(entry)}.`, links: [pageLink(entry)],
          badge: `Waiting for ${accountName(entry)}`, step: { label: 'Open your page', url: editorUrl(entry.mine) },
        };
      }
      return {
        text: `${entry.record.name}, offered by ${accountName(entry)}.`, links: [pageLink(entry)],
        step: { label: `Start your page from ${entry.record.name}`, url: `${editorUrl()}?from=${encodeURIComponent(entry.uri)}` },
      };
    }
    case 'waiting': {
      const { key, record, page } = event.handover;
      return {
        text: `${accountName(page)} started their page from ${record.name}: ${page.record.name}.`, links: [pageLink(page)],
        step: { label: `Mark ${record.name} moved`, url: `${editorUrl(key)}#handover` },
      };
    }
    case 'pending': {
      const { key, record } = event.page;
      return {
        text: record.name, links: [{ text: record.name, url: editorUrl(key) }],
        badge: `Offered to ${event.offeredToHandle || 'the other account'}: not started`,
      };
    }
    case 'named': {
      const entry = event.project;
      return {
        text: `${entry.record.name} names you as a contributor.`, links: [pageLink(entry)],
        ...(entry.record.unclaimed && { badge: `Made by ${madeBy(entry)}` }),
        // Confirm your part, unless you already have.
        ...(!event.confirmed && { step: { label: `Confirm your part in ${entry.record.name}`, url: `${APP_ORIGIN}${confirmPath(entry.uri)}` } }),
      };
    }
    case 'listed': {
      const { project: entry, reconstruction: { title } } = event;
      return {
        text: `${entry.record.name}${title ? ` lists your reconstruction “${title}”.` : ' lists one of your reconstructions.'}`,
        links: [pageLink(entry)],
      };
    }
    case 'claim': {
      const { person, project } = event;
      const page = project.did === own.did && !project.handle && own.handle ? { ...project, handle: own.handle } : project;
      // "Name (@handle)", so a display name alone can't pass for someone
      // else, with the person's profile as a link and their did and handle
      // as fields of their own (#103).
      const handle = handleOf(person).replace(/^@/, '');
      return {
        text: `${madeBy(person)} says they worked on ${project.record.name}: ${event.contribution.record.role}.`,
        person: { did: person.did, ...(handle && { handle }) },
        links: [{ text: madeBy(person), url: permanentProfileUrl(person.did) }, pageLink(page)],
        step: {
          label: 'Name them as a contributor',
          url: `${editorUrl(project.key)}?contributor=${encodeURIComponent(person.did)}#contributors`,
        },
      };
    }
    default: return null;
  }
}

export function createNotifications({ api = createApi(guardFetcher()) } = {}) {
  async function list(did) {
    let events;
    let ownHandle = '';
    try {
      [events, ownHandle] = await Promise.all([
        notificationEvents(api, did),
        // Links to your own pages use your handle, as the app's addresses do (#95).
        api.readIdentity(did).then(({ handle }) => (typeof handle === 'string' ? handle : ''), () => ''),
      ]);
    } catch {
      throw new Error(UNAVAILABLE);
    }
    const rows = [];
    for (const event of events) {
      const row = eventRow(event, { did, handle: ownHandle });
      if (!row) continue;
      rows.push({
        group: event.group, type: event.type, ...row,
        ...(event.at > 0 && { date: dates.format(new Date(event.at)), at: new Date(event.at).toISOString() }),
      });
    }
    return {
      ...(rows.length === 0 && !events.claimsUnavailable && { message: EMPTY }),
      groups: GROUPS.map(([id, title, hint]) => ({
        title, ...(hint && { hint }),
        // A failed read isn't "nobody": say so, in the app's words (#103).
        ...(id === 'claims' && events.claimsUnavailable && { unavailable: CLAIMS_UNAVAILABLE }),
        events: rows.filter((row) => row.group === id).map(({ group, ...row }) => row),
      })),
      note: NOTE,
    };
  }
  return { list };
}
