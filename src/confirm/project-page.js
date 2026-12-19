import express, { Router } from 'express';
import { escapeHtml } from '../html.js';
import { tocToMermaid, tocToText } from '../rules/toc-mermaid.mjs';
import { httpsUrl, recordWebUrl, provenanceLabel, stateLabel, flaggedState } from '../rules/profile.js';
import { PROJECT_ASSET_ROOT, PROJECT_ASSET_URL } from './assets/paths.js';
import { fundingText } from '../funding.js';
import { partDetails, partText, STATUSES } from '../contributions.js';
import { accountLabel, accountName } from '../accountNames.js';
import { copyLink, expiryText, preparedBy, shell, toldLine, OFFER_UNDO, PUBLISH_UNDO, REMOVE_UNDO } from './shell.js';
import { isGuildUrl, isProfileUrl, isProjectUrl } from '../pageUrls.js';
import { GUILD_ACTIONS, GUILD_REMOVALS } from '../guilds.js';
import { CONTRIBUTORS_NOTICE, readingsNotice } from '../project-fields.js';
import { guildPreview, guildTitle } from './guild-page.js';

export const PROJECT_CONFIRM_CSP = "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export function createProjectAssetRoutes() {
  const router = Router();
  router.use(PROJECT_ASSET_URL, express.static(PROJECT_ASSET_ROOT, { index: false, redirect: false }));
  return router;
}

const actions = {
  project_publish: ['Publish your ItFtI project', 'Publish project'],
  project_unpublish: ['Remove your published ItFtI project', 'Remove project'],
  theory_unpublish: ['Remove your theory of change', 'Remove theory of change'],
  theory_retry: ['Publish your theory of change', 'Publish theory of change'],
  funding_publish: ['Publish a funding entry', 'Publish funding'],
  funding_unpublish: ['Remove a funding entry', 'Remove funding entry'],
  project_offer: ['Offer your project page to another account', 'Offer this page'],
  project_move: ['Mark your project page moved', 'Mark this page moved'],
  project_contributors: ['Change your project’s contributors', 'Save contributors'],
  project_readings: ['Choose reconstructions on your project page', 'Save'],
  contribution_publish: ['Your part', 'Publish your part'],
  contribution_unpublish: ['Your part', 'Remove your part'],
  // A guild's own theory of change (itfti-website#178), in the project theory's words.
  guild_theory_publish: ['Publish your theory of change', 'Publish theory of change'],
  guild_theory_unpublish: ['Remove your theory of change', 'Remove theory of change'],
};

const who = (account) => account ? accountLabel(account) : 'another account';

function handoverPreview(action, candidate) {
  const name = `<strong>${escapeHtml(candidate.current.name)}</strong>`;
  if (action === 'project_offer') {
    if (!candidate.offeredTo) {
      return `<p>Withdraw the offer of ${name} to ${escapeHtml(who(candidate.withdrawnFrom))}.</p>
${candidate.startedPage ? `<p><strong>They have already published a page from this one:</strong> ${escapeHtml(candidate.startedPage.name)}. If you withdraw, their page stays, but this page won’t link to it.</p>` : '<p>Nothing else changes.</p>'}`;
    }
    return `<p>Offer ${name} to <strong>${escapeHtml(who(candidate.offeredTo))}</strong>.</p>
<ol><li>They start their own page from it and choose what to keep.</li><li>You mark this page moved. Anyone who opens it then finds a link to theirs.</li></ol>
<p>Anyone can see who a page is offered to. We don’t notify them, so send them this link after you approve:</p>
<p><code>${escapeHtml(candidate.startUrl)}</code></p>`;
  }
  const removes = [...candidate.leftBehind.theories.map((entry) => `Theory of change: ${entry.title}`), ...candidate.leftBehind.funding.map((entry) => `Funding: ${entry.title}`)];
  return `<p><strong>You can’t undo this.</strong> ${name} will only link to <strong>${escapeHtml(candidate.newPage.name)}</strong>, the page ${escapeHtml(who(candidate.newOwner))} started from it, and you can’t edit it again. Its theory and funding stop showing anywhere.</p>
${removes.length ? `<h2>Also removed from your account</h2><ul>${removes.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul><p>Reconstructions the new page keeps are never removed.</p>`
    : '<p>Its theory versions and funding entries stay in your account.</p>'}`;
}

// The people a page names, and the reconstructions it shows: by name, never by DID.
const listSection = (heading, lines) => lines.length
  ? `<h2>${escapeHtml(heading)}</h2><ul>${lines.map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>` : '';
const readingLine = ({ uri, title, author }) => `${title || uri}, by ${accountName(author)}`;

function fieldsPreview(action, candidate) {
  const name = `<p><strong>${escapeHtml(candidate.current.name)}</strong></p>`;
  if (action === 'project_contributors') {
    const { added, removed, after } = candidate.contributors;
    return `${name}
<p>${escapeHtml(CONTRIBUTORS_NOTICE)}</p>
${listSection('Added', added.map(accountLabel))}
${listSection('Removed', removed.map(accountLabel))}
<h2>${escapeHtml('Contributors after this change')}</h2>${plainValue(after.map(accountLabel))}`;
  }
  const { shown, noLongerShown } = candidate.readings;
  return `${name}
<p>${escapeHtml(readingsNotice(candidate.current.name))}</p>
${listSection('Shown', shown.map(readingLine))}
${listSection('No longer shown', noLongerShown.map(readingLine))}`;
}

const record = (value) => `<pre>${escapeHtml(JSON.stringify(value, null, 2) ?? 'Not set')}</pre>`;
const details = (rows) => `<dl>${rows.map(([label, value]) => `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(value)}</dd>`).join('')}</dl>`;

function theoryPreview(theory, holder) {
  const lines = tocToText(theory);
  const linkList = lines
    ? `<ul>${lines.split('\n').map((line) => `<li>${escapeHtml(line)}</li>`).join('')}</ul>`
    : '<p>No links between steps were provided.</p>';
  const uncertainty = escapeHtml(theory.uncertainty || 'None stated.');
  // A flywheel (focus "flywheel", itfti-website#210) is headed as the app heads it.
  const base = theory.focus === 'flywheel' ? 'Flywheel: how each turn reinforces the next' : 'Theory of change';
  const title = holder ? `${base}, reconstructed by ${holder.name}` : base;
  return `<h2>${escapeHtml(title)}</h2>
<h3>${escapeHtml(theory.title)}</h3>
${linkList}
<p class="multiline"><strong>Main uncertainty:</strong> ${uncertainty}</p>
<p class="multiline"><strong>How it was made:</strong> ${escapeHtml(theory.method || 'Not stated. Add a method to say what was read, the tools used and who checked it.')}</p>
<p>Support labels are the author’s judgement, with reasons. They are not measurements.</p>
${theoryDiagram(theory)}`;
}

function theoryDiagram(theory) {
  let source;
  try {
    // The app puts its text list below the diagram; this page puts it first.
    source = tocToMermaid(theory).replace(/^  accDescr:.*$/m, '  accDescr: A theory of change. The text above the diagram describes the links.');
  } catch {
    return '<p>The diagram could not be drawn. You can review the theory in the text above.</p>';
  }
  return `<h3 id="theory-diagram-title">Theory of change diagram</h3>
<p id="theory-diagram-description">The list above describes the links. Scroll inside the diagram to see more if it does not fit.</p>
<p id="theory-diagram-status" role="status">If the diagram does not load, you can review the theory in the text above.</p>
<div id="theory-diagram-box" class="diagram-box" role="region" aria-labelledby="theory-diagram-title" aria-describedby="theory-diagram-description" tabindex="0" hidden></div>
<template id="theory-diagram-source">${escapeHtml(source)}</template>
<script type="module" src="${PROJECT_ASSET_URL}/diagram.js"></script>`;
}

export function userLink(url, label) {
  try {
    const href = typeof url === 'string' && url.startsWith('at://') ? recordWebUrl(url) : httpsUrl(url);
    if (!href) throw new Error('Not a link.');
    return `<a href="${escapeHtml(href)}" target="_blank" rel="nofollow noopener noreferrer ugc">${escapeHtml(label)}</a>`;
  } catch {
    return `<span>${escapeHtml(label)}</span>`;
  }
}

function unclaimedNotice(project, holder, hasTheory) {
  if (!holder) return '';
  const attribution = `${project.name} hasn't claimed it${hasTheory ? " and didn't write the theory of change below" : ''}.`;
  return `<aside class="project-disclosure" aria-label="Unclaimed project">
<p><strong>${escapeHtml(holder.name)}</strong> made this page. ${escapeHtml(attribution)}</p>
<p>If you run ${escapeHtml(project.name)} and want this page claimed, changed or removed, email <a href="mailto:hello@citizeninfra.org">hello@citizeninfra.org</a>.</p>
</aside>`;
}

export function reportsPreview(reports) {
  return `<ul class="reports">${reports.map((report) => {
    const flagged = flaggedState(report.state);
    const status = report.statusUrl ? `<p>${userLink(report.statusUrl, 'Check report status')}</p>` : '';
    return `<li>
${flagged ? `<p class="report-flag">${escapeHtml(report.state === 'withdrawn' ? 'Withdrawn' : 'Corrected')}</p>${status}` : ''}
${userLink(report.url, report.title || report.id)}
<p class="report-context">${escapeHtml(provenanceLabel(report.provenance))} · ${escapeHtml(stateLabel(report.state))} · revision ${escapeHtml(report.revision)}</p>
${report.period ? `<p class="report-period">${escapeHtml(report.period)}</p>` : ''}
${flagged ? '' : status}
</li>`;
  }).join('\n')}</ul>`;
}

const fieldLabels = {
  name: 'Project name', summary: 'Summary', areas: 'Areas of impact', status: 'Status', unclaimed: 'Unclaimed page',
  links: 'Project links', reports: 'Reports & learning', supportProfile: 'How to support this project',
  label: 'Label', url: 'URL', id: 'Report ID', title: 'Title', revision: 'Revision',
  provenance: 'Report basis', state: 'State', period: 'Period', published: 'Published',
  statusUrl: 'Report status URL',
  funder: 'Funder', website: 'Website', orgId: 'Organisation ID', funderFile: 'Funder file', outcome: 'Outcome',
  programme: 'Programme or call', year: 'Year', kind: 'Kind of support', amount: 'Amount', value: 'Amount', currency: 'Currency', evidence: 'Evidence link',
};
export const fieldLabel = (field) => Object.hasOwn(fieldLabels, field) ? fieldLabels[field] : field.replace(/([a-z])([A-Z])/g, '$1 $2');

// `label` names nested fields; the profile page passes its own words.
export function plainValue(value, field, label = fieldLabel) {
  if (field === 'unclaimed') return value === true ? '<p>Unclaimed</p>' : '<p>Run by this account</p>';
  if (value == null || (Array.isArray(value) && !value.length)) return '<p>Not set.</p>';
  if (Array.isArray(value)) {
    return `<ul>${value.map((entry) => `<li>${typeof entry === 'object' && entry !== null ? plainValue(entry, undefined, label) : escapeHtml(entry)}</li>`).join('')}</ul>`;
  }
  if (typeof value === 'object') {
    return `<dl>${Object.entries(value).map(([key, item]) => `<dt>${escapeHtml(label(key))}</dt><dd>${plainValue(item, key, label)}</dd>`).join('')}</dl>`;
  }
  return `<p class="multiline">${escapeHtml(value)}</p>`;
}

function projectPreview(project, holder, hasTheory, { removal = false } = {}) {
  if (!project) return '';
  return `<section class="preview${removal ? ' removal' : ''}" aria-label="Project preview">
<h2 class="project-name">${escapeHtml(project.name)}</h2>
${unclaimedNotice(project, holder, hasTheory)}
${project.summary ? `<p class="project-summary multiline">${escapeHtml(project.summary)}</p>` : ''}
${project.areas?.length ? `<h3>Areas of impact</h3><ul class="areas">${project.areas.map((area) => `<li>${escapeHtml(area)}</li>`).join('')}</ul>` : ''}
${project.status ? `<p><strong>Status:</strong> ${escapeHtml(project.status)}</p>` : ''}
${project.links?.length ? `<h3>Project links</h3><ul>${project.links.map((entry) => `<li>${userLink(entry.url, entry.label)}</li>`).join('')}</ul>` : ''}
${project.reports?.length ? `<h3>Reports &amp; learning</h3><p>Report bases are declared by the author; see each report for its review.</p>${reportsPreview(project.reports)}` : ''}
${project.supportProfile ? `<h3>Support</h3><p>${userLink(project.supportProfile, 'How to support this project')}</p>` : ''}
</section>`;
}

// A funding entry as the project page will show it.
function fundingEntryPreview(record, holder, projectName) {
  const text = fundingText(record, { unclaimed: !!holder, holder: holder?.name, projectName });
  return `<li><strong>${escapeHtml(text.line)}</strong>
${record.outcome !== 'awarded' ? `<p>${escapeHtml(text.outcome)}</p>` : ''}
${text.evidence ? `<p>${userLink(text.evidence, 'Evidence')}</p>` : ''}</li>`;
}

function fundingList(records, holder, projectName) {
  const text = fundingText(records[0], { unclaimed: !!holder, holder: holder?.name, projectName });
  return `<p>${escapeHtml(text.attribution)}</p><ul>${records.map((record) => fundingEntryPreview(record, holder, projectName)).join('')}</ul>
<p>The funder didn’t write this. It is a public statement by the account that holds the project.</p>`;
}

function fundingPreview(action, candidate, holder) {
  const { project, funding, current, diff } = candidate;
  const projectName = project?.name ?? 'this project';
  const forProject = `<p>For the project <strong>${escapeHtml(projectName)}</strong>.</p>`;
  if (action === 'funding_unpublish') {
    return `${forProject}<h2>Funding entry to remove</h2>${fundingList([current], holder, projectName)}`;
  }
  const changes = current ? `<section aria-label="Funding changes"><h2>What changes</h2>
${diff.map(({ field, before, after }) =>
    `<h3>${escapeHtml(fieldLabel(field))}</h3><div class="change-values"><div><h4>Before</h4>${plainValue(before, field)}</div><div><h4>After</h4>${plainValue(after, field)}</div></div>`).join('\n') || '<p>No changes.</p>'}
</section>` : '';
  return `${forProject}<h2>This is how it will read on the project page</h2>${fundingList([funding], holder, projectName)}\n${changes}`;
}

// A part as the profile and project page will show it, with the app's words.
const partLabels = { role: 'What you did', kind: 'Kind of work', status: 'Status', summary: 'More detail', periodStart: 'From', periodEnd: 'Until' };
function partValue(value, field) {
  if (value == null || value === '') return '<p>Not set.</p>';
  if (field === 'kind' && typeof value === 'string') return `<p>${escapeHtml(value[0].toUpperCase() + value.slice(1))}</p>`;
  if (field === 'status') return `<p>${escapeHtml(STATUSES[value] || value)}</p>`;
  if (field === 'periodStart' || field === 'periodEnd') return `<p>${escapeHtml(partDetails({ [field]: value }).replace(/^(From|Until) /, '') || value)}</p>`;
  return plainValue(value, field);
}

function partPreview(action, candidate) {
  const { project, named, contribution, current, diff } = candidate;
  const shown = contribution ?? current;
  const text = partText(shown, { named, projectName: project.name });
  const part = `<ul class="part"><li>${named
    ? `<p><strong>${escapeHtml(project.name)}</strong></p><p class="confirmed">${escapeHtml(text.line)}</p>`
    : `<p><strong>${escapeHtml(project.name)}</strong></p><p>${escapeHtml(text.line)}</p>`}
${text.details ? `<p class="hint">${escapeHtml(text.details)}</p>` : ''}
${text.source ? `<p>${escapeHtml(text.source)}</p>` : ''}</li></ul>`;
  if (action === 'contribution_unpublish') return `<p>${escapeHtml(`Remove your part in ${project.name}?`)}</p>\n${part}`;
  const changes = current ? `<section aria-label="Changes to your part"><h2>What changes</h2>
${diff.filter(({ field }) => Object.hasOwn(partLabels, field)).map(({ field, before, after }) =>
    `<h3>${escapeHtml(partLabels[field])}</h3><div class="change-values"><div><h4>Before</h4>${partValue(before, field)}</div><div><h4>After</h4>${partValue(after, field)}</div></div>`).join('\n') || '<p>No changes.</p>'}
</section>` : '';
  return `<p>${escapeHtml(text.shownWhere)}</p>\n<h2>This is how it will read</h2>\n${part}\n${changes}`;
}

function publicationPreview(candidate, holder) {
  const { project, current, theory, diff } = candidate;
  const changes = current && project ? `<section aria-label="Project changes"><h2>What changes</h2>
${diff.map(({ field, before, after }) =>
    `<h3>${escapeHtml(fieldLabel(field))}</h3><div class="change-values"><div><h4>Before</h4>${plainValue(before, field)}</div><div><h4>After</h4>${plainValue(after, field)}</div></div>`).join('\n') || '<p>No project field changes.</p>'}
</section>` : '';
  const unchanged = !project ? '<p>This adds a new theory of change to the project. The project record will stay as it is.</p>' : '';
  const funding = candidate.fundingEntries?.length
    ? `<h2>Funding, published after the project</h2>${fundingList(candidate.fundingEntries, holder, (project || current)?.name)}` : '';
  const startsFrom = candidate.offered
    ? `<p>This page starts from <strong>${escapeHtml(candidate.offered.name)}</strong> by ${escapeHtml(who(candidate.offered.holder))}. After you publish, they mark that page moved. We don’t notify them, so tell them your page is ready.</p>` : '';
  return `${startsFrom}\n${projectPreview(project || current, holder, !!theory)}\n${unchanged}\n${changes}\n${theory ? theoryPreview(theory, holder) : ''}\n${funding}`;
}

function theoryRemoval({ record: value }) {
  return `<li><h3>${escapeHtml(value.title || 'Theory of change')}</h3>
${value.createdAt ? `<p>Published ${escapeHtml(value.createdAt.replace('T', ' ').replace(/Z$/, ' UTC'))}</p>` : ''}
<p class="multiline">${escapeHtml(tocToText(value))}</p>
${value.uncertainty ? `<p><strong>Main uncertainty:</strong> ${escapeHtml(value.uncertainty)}</p>` : ''}
<p>Support labels are judgements with reasons, not measurements.</p></li>`;
}

function removalPreview(action, candidate, holder) {
  const { current, theories } = candidate;
  const deletingProject = action === 'project_unpublish';
  const project = deletingProject
    ? `<h2>Project to remove</h2>${projectPreview(current, holder, theories.length > 0, { removal: true })}`
    : `${unclaimedNotice(current, holder, theories.length > 0)}<p>This does not remove the project record.</p>`;
  const theoryRecords = theories.length
    ? `<h2>Theories of change to remove</h2><ul>${theories.map(theoryRemoval).join('\n')}</ul>`
    : '<p>No theory of change records will be removed.</p>';
  return `${project}\n${theoryRecords}\n<p>Readings in other people’s accounts will stay untouched.</p>`;
}

// A guild's theory of change, headed as the guild page heads it. A guild's
// theory is always its own, so it never names a reconstructing account.
function guildTheoryPreview(action, candidate) {
  const forGuild = `<p>For the guild <strong>${escapeHtml(candidate.guildName)}</strong>.</p>`;
  if (action === 'guild_theory_unpublish') {
    return `${forGuild}\n<h2>Theories of change to remove</h2><ul>${candidate.theories.map(theoryRemoval).join('\n')}</ul>`;
  }
  return `${forGuild}\n<h2>This is how it will read on the guild page</h2>\n${theoryPreview(candidate.theory, null)}`;
}

function exactRecord({ action, currentCid, candidate, expiresAt }) {
  return `<details class="exact-record"><summary>Exact record</summary>
${details([
    ...(candidate.projectKey ? [['Project key', candidate.projectKey]] : []),
    ...(candidate.projectUri ? [['Project record URI', candidate.projectUri]] : []),
    ...(candidate.theoryKey ? [['Theory key', candidate.theoryKey]] : []),
    ...(candidate.fundingKey ? [['Funding key', candidate.fundingKey]] : []),
    ...(candidate.contributionKey ? [['Contribution key', candidate.contributionKey]] : []),
    ['Current CID', currentCid || 'None yet'],
  ])}
${record({ action, currentCid, expiresAt, candidate })}
</details>`;
}

// The line above the decision buttons: what happens next, and whether it can be undone.
function undoLine(action, candidate) {
  if (action === 'project_offer') return candidate.offeredTo ? OFFER_UNDO : '';
  if (action === 'project_move' || action === 'project_contributors' || action === 'project_readings') return '';
  return ['project_unpublish', 'theory_unpublish', 'funding_unpublish', 'contribution_unpublish', 'guild_theory_unpublish'].includes(action) || GUILD_REMOVALS.has(action) ? REMOVE_UNDO : PUBLISH_UNDO;
}

export function projectConfirmPage({ id, action, handle, displayName, pds, currentCid, candidate, expiresAt, clientName = '', now = Date.now() }) {
  const guild = GUILD_ACTIONS.has(action);
  const guildTheory = candidate.kind === 'guild-theory';
  const project = guild || guildTheory ? null : candidate.project ?? candidate.current;
  const holder = project?.unclaimed === true ? { name: accountName({ handle, displayName }) } : null;
  let [title, approve] = guild ? guildTitle(action, candidate) : actions[action];
  if (action === 'funding_publish' && candidate.current) [title, approve] = ['Publish changes to a funding entry', 'Publish changes'];
  if (action === 'contribution_publish' || action === 'contribution_unpublish') title = `Your part in ${candidate.project.name}`;
  if (action === 'contribution_publish' && candidate.current) approve = 'Save changes';
  if (action === 'project_offer' && !candidate.offeredTo) [title, approve] = ['Withdraw the offer of your project page', 'Withdraw the offer'];
  if (action === 'project_publish') {
    if (!candidate.project) [title, approve] = actions.theory_retry;
    else if (candidate.current) [title, approve] = ['Publish changes to your ItFtI project', 'Publish changes'];
  }
  if (holder && (action === 'project_publish' || action === 'theory_retry')) {
    title = !candidate.project ? 'Publish a reconstructed theory of change'
      : candidate.current ? 'Publish changes to an unclaimed project page' : 'Publish an unclaimed project page';
  }
  const account = `<p class="account">Account: <strong>${escapeHtml(accountLabel({ handle, displayName }))}</strong></p>
<p class="prepared-by">${escapeHtml(preparedBy(clientName))}</p>
<p class="expiry">${escapeHtml(expiryText(expiresAt, now))}</p>
${pds ? `<p>Account server: ${escapeHtml(pds)}</p>` : ''}`;
  const preview = guild ? guildPreview(action, candidate, { handle, now })
    : guildTheory ? guildTheoryPreview(action, candidate)
    : action === 'project_offer' || action === 'project_move' ? handoverPreview(action, candidate)
    : action === 'project_contributors' || action === 'project_readings' ? fieldsPreview(action, candidate)
    : action === 'funding_publish' || action === 'funding_unpublish' ? fundingPreview(action, candidate, holder)
    : action === 'contribution_publish' || action === 'contribution_unpublish' ? partPreview(action, candidate)
    : action === 'project_unpublish' || action === 'theory_unpublish'
      ? removalPreview(action, candidate, holder)
      : publicationPreview(candidate, holder);
  const undo = undoLine(action, candidate);
  return shell(title, `${account}
${preview}
<form class="decision" method="POST" action="/confirm/${escapeHtml(encodeURIComponent(id))}">
  ${undo ? `<p class="undo">${escapeHtml(undo)}</p>` : ''}
  <div class="actions">
    <button type="submit" name="decision" value="confirm">${escapeHtml(approve)}</button>
    <button type="submit" name="decision" value="cancel" class="deny">Cancel</button>
  </div>
  <label for="project-note">Note to your agent</label>
  <p id="project-note-help" class="hint">To ask for changes, say what you want your agent to revise.</p>
  <textarea id="project-note" name="note" rows="3" maxlength="1000" aria-describedby="project-note-help"></textarea>
  <div class="actions">
    <button type="submit" name="decision" value="changes_requested" class="deny">Ask for changes</button>
  </div>
</form>
${exactRecord({ action, currentCid, candidate, expiresAt })}`);
}

function localRetryPath(url) {
  if (typeof url !== 'string') return null;
  if (/^\/(?![\\/])[^\s\\]*$/.test(url)) return url;
  // The tool returns an absolute retry URL. In the browser, use its local confirmation path.
  return /^https?:\/\/[^/?#]+(\/confirm\/[A-Za-z0-9_-]+)$/.exec(url)?.[1] ?? null;
}

// `told` is set after a decision: the connected app's name, or '' when unknown.
// `backUrl` links back to the change from a form error.
export function projectMessagePage({ title, message, publicUrl, retryUrl, note, startUrl, told, backUrl }) {
  // A project or profile address in handle or DID form (itfti-website#163).
  const publicLink = isProjectUrl(publicUrl)
    ? `<p><a href="${escapeHtml(publicUrl)}">View the project page</a></p>`
    : isProfileUrl(publicUrl)
      ? `<p><a href="${escapeHtml(publicUrl)}">See it on your profile</a></p>`
      : isGuildUrl(publicUrl) ? `<p><a href="${escapeHtml(publicUrl)}">View the guild page</a></p>` : '';
  const start = typeof startUrl === 'string' && startUrl.startsWith('https://app.itfti.org/projects/edit/new?from=')
    ? `<p>Send them this link to start their page:</p>\n${copyLink(startUrl)}` : '';
  const retryPath = localRetryPath(retryUrl);
  const retryLabel = retryPath?.startsWith('/auth/login?') ? 'Sign in again' : 'Review and retry the theory of change';
  const retryLink = retryPath ? `<p><a href="${escapeHtml(retryPath)}">${escapeHtml(retryLabel)}</a></p>` : '';
  const feedback = note ? `<h2>Note to your agent</h2><p class="multiline">${escapeHtml(note)}</p>` : '';
  const backPath = localRetryPath(backUrl);
  const back = backPath?.startsWith('/confirm/') ? `<p><a href="${escapeHtml(backPath)}">Back to the change</a></p>` : '';
  const next = typeof told === 'string' ? `<p class="next-step">${escapeHtml(toldLine(told))}</p>` : '';
  return shell(title, `<p>${escapeHtml(message)}</p>\n${start}\n${feedback}\n${publicLink}\n${retryLink}\n${back}\n${next}`);
}
