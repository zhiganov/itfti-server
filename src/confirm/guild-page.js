// The guild and support previews on the confirmation page, drawn as the app's
// guild page shows them (itfti-website app/src/guild-view.js): the guild's
// name, summary, areas, links, reports and support link, and each support as
// a row with what it covers, its period and an Ended badge. Supports are
// one-sided, so the words never say the project agreed to anything.
import { escapeHtml } from '../html.js';
import { firstLine, guildName, supportEnded, supportPeriod } from '../rules/guilds.js';
import { projectUrl } from '../pageUrls.js';
import { liveProjectName } from '../rules/project-ref.js';
import { fieldLabel, plainValue, reportsPreview, userLink } from './project-page.js';

const titles = {
  guild_publish: ['Publish your guild', 'Publish guild'],
  guild_unpublish: ['Remove your guild', 'Remove guild'],
  support_publish: ['Publish a support', 'Publish support'],
  support_end: ['End a support', 'End support'],
  support_unpublish: ['Remove a support', 'Remove support'],
};

// The page title and approve button.
export function guildTitle(action, candidate) {
  if (action === 'guild_publish' && candidate.current) return ['Publish changes to your guild', 'Publish changes'];
  if (action === 'support_publish' && candidate.current) return ['Publish changes to a support', 'Publish changes'];
  return titles[action];
}

// The app's words for the guild and support fields.
const labels = { name: 'Name', links: 'Guild links', supportProfile: 'Support link', covers: 'What the support covers', periodStart: 'Since', periodEnd: 'Until', project: 'Project name' };
const label = (field) => Object.hasOwn(labels, field) ? labels[field] : fieldLabel(field);

const months = new Intl.DateTimeFormat('en-GB', { month: 'long', year: 'numeric', timeZone: 'UTC' });
function value(item, field) {
  if (item == null || item === '') return plainValue(null, field);
  if (field === 'project') return plainValue(item.name, field);
  if ((field === 'periodStart' || field === 'periodEnd') && !Number.isNaN(Date.parse(item))) return plainValue(months.format(new Date(Date.parse(item))), field);
  return plainValue(item, field);
}

function changes(diff, name) {
  const shown = diff.filter(({ field }) => field !== 'kind' && field !== 'createdAt');
  return `<section aria-label="${escapeHtml(name)}"><h2>What changes</h2>
${shown.map(({ field, before, after }) =>
    `<h3>${escapeHtml(label(field))}</h3><div class="change-values"><div><h4>Before</h4>${value(before, field)}</div><div><h4>After</h4>${value(after, field)}</div></div>`).join('\n') || '<p>No changes.</p>'}
</section>`;
}

// The guild record as its page shows it under the byline.
export function guildRecordPreview(group, handle, { removal = false } = {}) {
  return `<section class="preview${removal ? ' removal' : ''}" aria-labelledby="guild-name">
<h2 class="project-name" id="guild-name">${escapeHtml(guildName(group) || handle)}</h2>
${group.summary ? `<p class="project-summary multiline">${escapeHtml(group.summary)}</p>` : ''}
${group.areas?.length ? `<h3>Areas of impact</h3><ul class="areas">${group.areas.map((area) => `<li>${escapeHtml(area)}</li>`).join('')}</ul>` : ''}
${group.links?.length ? `<h3>Guild links</h3><ul>${group.links.map((entry) => `<li>${userLink(entry.url, entry.label)}</li>`).join('')}</ul>` : ''}
${group.reports?.length ? `<h3>Reports &amp; learning</h3><p>Basis set by the author.</p>${reportsPreview(group.reports)}` : ''}
${group.supportProfile ? `<h3>Support</h3><p>${userLink(group.supportProfile, 'Support this guild')}</p>` : ''}
</section>`;
}

// One support as the guild page lists it: the project, then what it covers
// and its period, with an Ended badge once it has ended.
export function supportRow(record, page, now = Date.now()) {
  const period = supportPeriod(record);
  const ended = supportEnded(record, now);
  const covers = record.covers?.trim();
  const name = page?.record
    ? `${userLink(projectUrl(page.did, page.key), page.record.name)}${page.record.status ? `<span class="hint"> · ${escapeHtml(page.record.status)}</span>` : ''}
${firstLine(page.record.summary) ? `<p>${escapeHtml(firstLine(page.record.summary))}</p>` : ''}`
    : `<strong>${escapeHtml(record.project.name)}</strong>`;
  return `<ul class="supports"><li>${name}
${covers ? `<p class="hint">${escapeHtml(`Covers: ${covers}`)}</p>` : ''}
${period || ended ? `<p class="hint support-period">${escapeHtml(period)}${period && ended ? ' ' : ''}${ended ? '<span class="badge">Ended</span>' : ''}</p>` : ''}
</li></ul>`;
}

export const SUPPORTS_HINT = 'The guild says it supports these. The projects haven’t confirmed it.';
export const ENDED_LINE = 'The guild page will show it as ended.';
export const SUPPORTS_STAY = 'Its supports stay until you remove them.';

export function guildPreview(action, candidate, { handle, now = Date.now() } = {}) {
  const heading = '<h2>This is how it will read on the guild page</h2>';
  if (action === 'guild_unpublish') {
    return `<h2>Guild to remove</h2>\n${guildRecordPreview(candidate.current, handle, { removal: true })}\n<p>${escapeHtml(SUPPORTS_STAY)}</p>`;
  }
  if (action === 'guild_publish') {
    return `${heading}\n${guildRecordPreview(candidate.group, handle)}\n${candidate.current ? changes(candidate.diff, 'What changes') : ''}`;
  }
  const shown = candidate.support ?? candidate.current;
  // The live page's name, not the copy saved in the support (itfti-website#162).
  const projectName = liveProjectName(shown.project, candidate.page?.record);
  const forProject = `<p>For the project <strong>${escapeHtml(projectName)}</strong>.</p>`;
  if (action === 'support_unpublish') {
    return `${forProject}\n<h2>Support to remove</h2>\n<section class="preview removal" aria-label="${escapeHtml(projectName)}">${supportRow(shown, candidate.page, now)}</section>`;
  }
  const row = `<section class="preview" aria-label="${escapeHtml(projectName)}">${supportRow(shown, candidate.page, now)}</section>`;
  return `${forProject}\n${heading}\n${row}\n${action === 'support_end' ? `<p>${escapeHtml(ENDED_LINE)}</p>\n` : ''}<p>${escapeHtml(SUPPORTS_HINT)}</p>
${candidate.current ? changes(candidate.diff, 'What changes') : ''}`;
}
