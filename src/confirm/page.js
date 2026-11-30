// HTML for the confirmation pages. Every dynamic value goes through escapeHtml.
export const escapeHtml = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

// No scripts, no external loads, forms may only post back to this site.
export const CONFIRM_CSP = "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

export const STALE_MESSAGE = 'Your profile changed since this was prepared. Ask your agent to prepare the update again.';
export const GONE_MESSAGE = 'This confirmation link has expired or was already used. Ask your agent to prepare the change again.';
export const DIFFERENT_ACCOUNT_MESSAGE = 'You are signed in as a different account from the one this change was prepared for. Nothing was changed.';

const json = (value) => JSON.stringify(value, null, 2);

function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font-family:system-ui;max-width:720px;margin:40px auto;padding:20px;color:#1c1917}
dl{display:grid;grid-template-columns:max-content 1fr;gap:4px 16px}dt{font-weight:600}dd{margin:0;word-break:break-all}
pre{background:#f5f5f4;padding:12px;border-radius:4px;overflow:auto;white-space:pre-wrap;word-break:break-word}
button{background:#1c1917;color:white;border:none;padding:10px 20px;border-radius:4px;cursor:pointer;margin:4px 8px 4px 0}
button.cancel{background:white;color:#1c1917;border:1px solid #d6d3d1}</style>
</head>
<body>
${body}
</body>
</html>`;
}

export function messagePage(title, message) {
  return shell(title, `<h2>${escapeHtml(title)}</h2>\n<p>${escapeHtml(message)}</p>`);
}

// Shown when the signed-in account is not the one the change was prepared for. No write form,
// only a way to sign in with the other account and come back to this link.
export function differentAccountPage(id) {
  const href = escapeHtml(`/auth/login?return=/confirm/${id}`);
  return shell('Different account', `<h2>Different account</h2>\n<p>${escapeHtml(DIFFERENT_ACCOUNT_MESSAGE)}</p>\n<p><a href="${href}">Sign in with a different account</a></p>`);
}

export function loginLinkPage(returnPath) {
  return shell('Sign in', `<h2>Sign in</h2>\n<p>Sign in with the account this change is for, then open the confirmation link again.</p>\n<p><a href="${escapeHtml(`/auth/login?return=${returnPath}`)}">Sign in</a></p>`);
}

export function confirmPage({ id, action, handle, did, pds, currentCid, candidate, current, diff, expiresAt }) {
  const heading = action === 'publish' ? 'Publish your ItFtI profile' : 'Remove your published ItFtI profile';
  const rows = [
    ['Account', `${handle} (${did})`],
    ['Account server', pds || 'Not known until the profile exists'],
    ['Current version', currentCid || 'None yet (a new profile)'],
    ['Link expires', expiresAt],
  ];
  const details = `<dl>${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`).join('')}</dl>`;
  let content;
  if (action === 'publish') {
    const diffHtml = diff.length
      ? diff.map((d) => `<h4>${escapeHtml(d.field)}</h4>\n<p>Before</p>\n<pre>${escapeHtml(json(d.before))}</pre>\n<p>After</p>\n<pre>${escapeHtml(json(d.after))}</pre>`).join('\n')
      : '<p>No field changes.</p>';
    content = `<h3>What changes</h3>\n${diffHtml}\n<h3>The full record that will be published</h3>\n<pre>${escapeHtml(json(candidate))}</pre>`;
  } else {
    content = `<p>This deletes your published profile record. The current record is shown below.</p>\n<pre>${escapeHtml(json(current))}</pre>`;
  }
  const form = `<form method="POST" action="/confirm/${escapeHtml(id)}">
  <button type="submit" name="decision" value="confirm">Confirm</button>
  <button type="submit" name="decision" value="cancel" class="cancel">Cancel</button>
</form>`;
  return shell(heading, `<h2>${escapeHtml(heading)}</h2>\n${details}\n${content}\n${form}`);
}
