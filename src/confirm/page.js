// HTML for the profile confirmation pages and the shared message pages.
// Every dynamic value goes through escapeHtml.
import { escapeHtml } from '../html.js';
import { accountLabel } from '../accountNames.js';
import { shell, expiryText, notToldLine, preparedBy, toldLine, PUBLISH_UNDO, REMOVE_UNDO } from './shell.js';
import { fieldLabel, plainValue, reportsPreview, userLink } from './project-page.js';
import { profileUrl } from '../pageUrls.js';

// No scripts and no external loads: the sign-in stylesheet and its fonts come from this
// site. Forms may only post back to this site.
export const CONFIRM_CSP = "default-src 'none'; style-src 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const STALE_MESSAGE = 'Your profile changed since this was prepared. Ask your agent to prepare the update again.';
export const GONE_MESSAGE = 'This confirmation link has expired or was already used. Ask your agent to prepare the change again.';
export const DIFFERENT_ACCOUNT_MESSAGE = 'You are signed in as a different account from the one this change was prepared for. Nothing was changed.';

const json = (value) => JSON.stringify(value, null, 2);

// `backTo` is a pending id: the page links back to that change. `told` is set after a
// decision the connected app can read back: a string (the app's name, or '' when unknown).
// `profileDid` links a published profile, by its handle when the server knows
// it: `profileHandle`, just read back, or one verified earlier.
export function messagePage(title, message, { backTo, told, notTold, profileDid, profileHandle } = {}) {
  const back = backTo ? `\n<p><a href="/confirm/${escapeHtml(encodeURIComponent(backTo))}">Back to the change</a></p>` : '';
  const profile = profileDid ? `\n<p><a href="${escapeHtml(profileUrl(profileDid, profileHandle))}">See your profile</a></p>` : '';
  const next = typeof told === 'string' ? `\n<p class="next-step">${escapeHtml(toldLine(told))}</p>`
    : typeof notTold === 'string' ? `\n<p class="next-step">${escapeHtml(notToldLine(notTold))}</p>` : '';
  return shell(title, `<p>${escapeHtml(message)}</p>${profile}${back}${next}`);
}

// Shown when the signed-in account is not the one the change was prepared for. No write form,
// only a way to sign in with the other account and come back to this link.
export function differentAccountPage(id) {
  const href = escapeHtml(`/auth/login?return=/confirm/${id}`);
  return shell('Different account', `<p>${escapeHtml(DIFFERENT_ACCOUNT_MESSAGE)}</p>\n<p><a href="${href}">Sign in with a different account</a></p>`);
}

export function loginLinkPage(returnPath, { expired = false } = {}) {
  const title = expired ? 'Sign in again' : 'Sign in';
  const message = expired
    ? 'Your connection to Bluesky expired. Nothing was written. Sign in to review and confirm the change again.'
    : 'Sign in with the account this change is for, then open the confirmation link again.';
  return shell(title, `<p>${escapeHtml(message)}</p>\n<p><a href="${escapeHtml(`/auth/login?return=${returnPath}`)}">Sign in</a></p>`);
}

// The app's words for each profile field, so a change reads as the editor does.
const profileLabels = {
  summary: 'What are you working on?',
  areas: 'Areas of impact',
  tags: 'Areas of impact',
  reports: 'Reports & learning',
  supportProfile: 'How people can support your work',
  badge: 'Impact-card URL',
};
const profileLabel = (field) => Object.hasOwn(profileLabels, field) ? profileLabels[field] : fieldLabel(field);

function profilePreview(record, { removal = false } = {}) {
  if (!record) return '';
  const areas = record.areas ?? record.tags;
  // Dashed: a draft not yet published. Solid: the record as published now, about to go.
  return `<section class="preview${removal ? ' removal' : ''}" aria-label="Profile preview">
${record.summary ? `<p class="profile-summary multiline">${escapeHtml(record.summary)}</p>` : ''}
${areas?.length ? `<h3>${escapeHtml(profileLabels.areas)}</h3><ul class="areas">${areas.map((area) => `<li>${escapeHtml(area)}</li>`).join('')}</ul>` : ''}
${record.reports?.length ? `<h3>${escapeHtml(profileLabels.reports)}</h3>${reportsPreview(record.reports)}` : ''}
${record.supportProfile ? `<h3>${escapeHtml(profileLabels.supportProfile)}</h3><p>${userLink(record.supportProfile, record.supportProfile)}</p>` : ''}
${record.badge ? `<h3>${escapeHtml(profileLabels.badge)}</h3><p>${userLink(record.badge, record.badge)}</p>` : ''}
</section>`;
}

// Reports read as the preview draws them, not as raw fields.
const changeValue = (value, field) => field === 'reports'
  ? (Array.isArray(value) && value.length ? reportsPreview(value) : '<p>Not set.</p>') : plainValue(value, field, profileLabel);

function profileChanges(diff) {
  // In the editor's order; other fields follow.
  const order = Object.keys(profileLabels);
  const rank = (field) => (order.includes(field) ? order.indexOf(field) : order.length);
  const shown = diff.filter(({ field }) => field !== '$type').sort((a, b) => rank(a.field) - rank(b.field));
  return `<section aria-label="Profile changes"><h2>What changes</h2>
${shown.map(({ field, before, after }) =>
    `<h3>${escapeHtml(profileLabel(field))}</h3><div class="change-values"><div><h4>Before</h4>${changeValue(before, field)}</div><div><h4>After</h4>${changeValue(after, field)}</div></div>`).join('\n') || '<p>No field changes.</p>'}
</section>`;
}

function exactRecord({ pds, currentCid, record }) {
  return `<details class="exact-record"><summary>Exact record</summary>
<dl><dt>Account server</dt><dd>${escapeHtml(pds || 'Not known until the profile exists')}</dd><dt>Current version</dt><dd>${escapeHtml(currentCid || 'None yet (a new profile)')}</dd></dl>
<pre>${escapeHtml(json(record) ?? 'Not set')}</pre>
</details>`;
}

export function confirmPage({ id, action, handle, displayName, pds, currentCid, candidate, current, diff = [], expiresAt, clientName = '', now = Date.now() }) {
  const publishing = action === 'publish';
  const title = publishing ? 'Publish your ItFtI profile' : 'Remove your ItFtI profile';
  const approve = publishing ? 'Publish profile' : 'Remove profile';
  const content = publishing
    ? `<h2>This is how it will read</h2>\n${profilePreview(candidate)}\n${current ? profileChanges(diff) : ''}`
    : `<h2>Profile to remove</h2>\n${profilePreview(current, { removal: true })}`;
  return shell(title, `<p class="account">Account: <strong>${escapeHtml(accountLabel({ handle, displayName }))}</strong></p>
<p class="prepared-by">${escapeHtml(preparedBy(clientName))}</p>
<p class="expiry">${escapeHtml(expiryText(expiresAt, now))}</p>
${content}
<form class="decision" method="POST" action="/confirm/${escapeHtml(encodeURIComponent(id))}">
  <p class="undo">${escapeHtml(publishing ? PUBLISH_UNDO : REMOVE_UNDO)}</p>
  <div class="actions">
    <button type="submit" name="decision" value="confirm">${escapeHtml(approve)}</button>
    <button type="submit" name="decision" value="cancel" class="deny">Cancel</button>
  </div>
</form>
${exactRecord({ pds, currentCid, record: publishing ? candidate : current })}`);
}
