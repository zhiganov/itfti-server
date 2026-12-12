// The page shell and shared lines for confirmation and message pages. They use the
// sign-in stylesheet, so they follow itfti-website DESIGN.md as sign-in does.
// Every dynamic value goes through escapeHtml.
import { escapeHtml, SOURCE_FOOTER } from '../html.js';
import { PROJECT_ASSET_URL } from './assets/paths.js';

export const SIGN_IN_ASSETS = '/assets/itfti-sign-in';

export function shell(title, body) {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#890405">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="${SIGN_IN_ASSETS}/sign-in.css">
  <link rel="stylesheet" href="${SIGN_IN_ASSETS}/confirm.css">
</head>
<body class="confirm">
<main>
<h1>${escapeHtml(title)}</h1>
${body}
</main>
<footer>${SOURCE_FOOTER}</footer>
</body>
</html>`;
}

// "This link expires in 10 minutes, at 13:20 UTC."
export function expiryText(expiresAt, now = Date.now()) {
  const at = typeof expiresAt === 'number' ? expiresAt : Date.parse(expiresAt);
  if (!Number.isFinite(at)) return 'Link expiry is unavailable.';
  const time = `${new Date(at).toISOString().slice(11, 16)} UTC`;
  const minutes = Math.ceil((at - now) / 60000);
  return minutes > 0
    ? `This link expires in ${minutes} minute${minutes === 1 ? '' : 's'}, at ${time}.`
    : `This link expired at ${time}.`;
}

const appName = (name) => (typeof name === 'string' ? name.trim() : '');

export const preparedBy = (clientName) => `Prepared by ${appName(clientName) || 'your agent'}`;

// Shown after a decision the connected app can read back.
export const toldLine = (clientName) =>
  `${appName(clientName) || 'Your agent'} has been told. You can close this tab and go back to the chat.`;

// Shown after a profile decision: the connected app isn't told about these.
export const notToldLine = (clientName) =>
  `${appName(clientName) || 'Your agent'} isn’t told about this. Go back to the chat and tell it.`;

export const PUBLISH_UNDO = 'Anyone can read this once it’s published. You can change or remove it later.';
export const REMOVE_UNDO = 'This deletes the record from your account, and links to it stop working. Your agent can publish it again from a draft.';
export const OFFER_UNDO = 'You can withdraw the offer until the page moves.';

// The start link with a Copy link button. Without JavaScript the button stays hidden
// and the link stays selectable text.
export function copyLink(url, id = 'start-link') {
  return `<div class="copy-link">
<p><code id="${escapeHtml(id)}">${escapeHtml(url)}</code></p>
<p class="copy-actions"><button type="button" class="deny" data-copy="${escapeHtml(id)}" hidden>Copy link</button> <span class="copy-status" role="status"></span></p>
</div>
<script type="module" src="${PROJECT_ASSET_URL}/copy-link.js"></script>`;
}
