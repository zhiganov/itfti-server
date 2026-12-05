const input = document.getElementById('bluesky-handle');
const form = input.form;
const list = document.getElementById('handle-suggestions');
const status = document.getElementById('handle-search-status');
const directory = document.getElementById('handle-autocomplete').dataset.directory;
const submitButtons = form.querySelectorAll('button[type="submit"]');
const resultLimit = 4;
let debounce;
let pending;
let active = -1;
let submitting = false;

document.getElementById('handle-search-help').hidden = false;
input.setAttribute('role', 'combobox');
input.setAttribute('aria-autocomplete', 'list');
input.setAttribute('aria-controls', list.id);
input.setAttribute('aria-expanded', 'false');

function stopSearch() {
  clearTimeout(debounce);
  pending?.abort();
  pending = undefined;
}

function dismiss() {
  stopSearch();
  active = -1;
  input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded', 'false');
  list.hidden = true;
  list.replaceChildren();
  if (!submitting) status.textContent = '';
}

function showMatches(actors) {
  const seen = new Set();
  for (const actor of actors) {
    const handle = typeof actor?.handle === 'string' ? actor.handle.toLowerCase() : '';
    if (handle === 'handle.invalid' || handle.length > 253 ||
        !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(handle) || seen.has(handle)) continue;
    seen.add(handle);

    const option = document.createElement('li');
    option.id = `${list.id}-${seen.size}`;
    option.dataset.handle = handle;
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', 'false');
    const name = typeof actor.displayName === 'string' ? actor.displayName.trim() : '';
    if (name && name.toLowerCase() !== handle && name.toLowerCase() !== `@${handle}`) {
      const label = document.createElement('strong');
      label.dir = 'auto';
      label.textContent = name;
      option.append(label);
    }
    const account = document.createElement(option.childElementCount ? 'span' : 'strong');
    account.dir = 'ltr';
    account.textContent = `@${handle}`;
    option.append(account);
    list.append(option);
    if (seen.size === resultLimit) break;
  }
  if (seen.size === 0) {
    status.textContent = 'No matches. Enter your full handle to sign in.';
    return;
  }
  list.hidden = false;
  input.setAttribute('aria-expanded', 'true');
  status.textContent = seen.size === 1 ? '1 matching account.' : `${seen.size} matching accounts.`;
}

async function search(query) {
  const controller = new AbortController();
  pending = controller;
  status.textContent = 'Searching Bluesky…';
  try {
    const url = new URL(directory);
    url.search = new URLSearchParams({ q: query, limit: String(resultLimit) });
    const response = await fetch(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      redirect: 'error',
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(3500)]),
    });
    if (!response.ok) throw new Error('Directory request failed');
    const data = await response.json();
    if (pending !== controller) return;
    if (!Array.isArray(data?.actors)) throw new Error('Unexpected directory response');
    showMatches(data.actors);
  } catch {
    if (pending === controller) status.textContent = 'Suggestions are unavailable. Enter your full handle to sign in.';
  } finally {
    if (pending === controller) pending = undefined;
  }
}

function queueSearch() {
  if (submitting) return;
  dismiss();
  const query = input.value.trim().replace(/^@+/, '');
  if (query.length < 3 || query.length > 253 || !/^[a-z0-9.-]+$/i.test(query)) return;
  debounce = setTimeout(() => search(query), 250);
}

function choose(option) {
  if (submitting) return;
  input.value = option.dataset.handle;
  form.requestSubmit();
}

input.addEventListener('input', (event) => {
  if (!event.isComposing) queueSearch();
});
input.addEventListener('compositionstart', dismiss);
input.addEventListener('compositionend', queueSearch);
// Blur can precede a tap on a button below the list. Keep its position until the click.
input.addEventListener('blur', stopSearch);
document.addEventListener('click', (event) => {
  if (event.target !== input && !list.contains(event.target)) dismiss();
});
form.addEventListener('submit', (event) => {
  if (submitting) {
    event.preventDefault();
    return;
  }
  submitting = true;
  dismiss();
  input.readOnly = true;
  // Keep successful form controls enabled so a Cancel submitter sends its value.
  for (const button of submitButtons) button.setAttribute('aria-disabled', 'true');
  status.textContent = event.submitter?.value === 'deny'
    ? 'Returning to the connected app…'
    : 'Opening Bluesky sign-in…';
});
window.addEventListener('pagehide', dismiss);
window.addEventListener('pageshow', (event) => {
  if (!event.persisted || !submitting) return;
  submitting = false;
  input.readOnly = false;
  for (const button of submitButtons) button.removeAttribute('aria-disabled');
  dismiss();
});

// Keep focus on the field while a mouse or tap activates a suggestion.
list.addEventListener('mousedown', (event) => event.preventDefault());
list.addEventListener('click', (event) => {
  const option = event.target.closest('[role="option"]');
  if (option) choose(option);
});

input.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape' && !list.hidden) event.preventDefault();
    dismiss();
    return;
  }
  if (list.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (event.key === 'Enter' && active !== -1) {
    event.preventDefault();
    choose(list.children[active]);
  } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    list.children[active]?.setAttribute('aria-selected', 'false');
    const last = list.children.length - 1;
    if (event.key === 'ArrowDown') active = active === last ? 0 : active + 1;
    else active = active <= 0 ? last : active - 1;
    const option = list.children[active];
    option.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', option.id);
    option.scrollIntoView({ block: 'nearest' });
  }
});
