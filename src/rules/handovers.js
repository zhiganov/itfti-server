import { badge, buttonGroup, buttonLink, link } from './dom.js';
import { accountName } from './account-names.js';
import { suppressedDids } from './moderation.js';
import { PROJECT, projectPath } from './projects.js';

// Handovers that involve the signed-in account, read from the public index.
// Your projects and Notifications both draw from here, with the same words.
const editorPath = (key) => `/projects/edit/${key ? encodeURIComponent(key) : 'new'}`;

export async function handoversFor(api, did, own) {
  const offeredToMe = (await api.projectsWhere({ offeredTo: did }))
    .filter((entry) => entry.did !== did && !entry.record.movedTo && !suppressedDids.has(entry.did));
  const started = new Map(own.filter(({ record }) => record.movedFrom).map(({ key, record }) => [record.movedFrom, key]));
  const offers = offeredToMe.map((entry) => ({ ...entry, mine: started.get(entry.uri) || null }));
  const waiting = [];
  const pending = [];
  for (const { key, record } of own.filter(({ record: page }) => page.offeredTo && !page.movedTo)) {
    const uri = `at://${did}/${PROJECT}/${key}`;
    const pages = (await api.projectsWhere({ movedFrom: uri })).filter((entry) => entry.did === record.offeredTo);
    if (pages.length) waiting.push({ key, record, page: pages[0] });
    else pending.push({ key, record });
  }
  return { offers, waiting, pending };
}

// One sentence and one step per handover, the same on both pages.
export function offerRow(entry) {
  return {
    text: [link(projectPath(entry.did, entry.key), entry.record.name), `, offered by ${accountName(entry)}.`],
    step: entry.mine
      ? buttonGroup(buttonLink(editorPath(entry.mine), 'Open your page', { kind: 'secondary', size: 'sm' }), badge(`Waiting for ${accountName(entry)}`))
      : buttonLink(`${editorPath()}?from=${encodeURIComponent(entry.uri)}`, `Start your page from ${entry.record.name}`, { kind: 'secondary', size: 'sm' }),
  };
}

export function waitingRow({ key, record, page }) {
  return {
    text: [`${accountName(page)} started their page from ${record.name}: `, link(projectPath(page.did, page.key), page.record.name), '.'],
    step: buttonLink(`${editorPath(key)}#handover`, `Mark ${record.name} moved`, { kind: 'secondary', size: 'sm' }),
  };
}

// A page this account offered that the other account hasn't started from yet,
// named by the other account's handle.
export function pendingRow({ key, record }, name) {
  return {
    text: [link(editorPath(key), record.name), ' ', badge(`Offered to ${name}: not started`)],
    step: null,
  };
}
