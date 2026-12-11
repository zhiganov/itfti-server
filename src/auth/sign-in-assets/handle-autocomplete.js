// Find your Bluesky account by name or handle, as in the ItFtI app
// (itfti-website app/src/account-search.js). Suggestions come from Bluesky's
// public typeahead. Choosing one continues to sign-in; Bluesky's own sign-in
// then confirms the account. A typed handle or DID still works without them.
const input = document.getElementById('bluesky-handle');
const form = input.form;
const list = document.getElementById('handle-suggestions');
const status = document.getElementById('handle-search-status');
const field = document.getElementById('handle-field');
const directory = document.getElementById('handle-autocomplete').dataset.directory;
const submitButtons = form.querySelectorAll('button[type="submit"]');
const HANDLE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
const DID = /^did:(?:plc:[a-z2-7]{24}|web:[a-z0-9.-]+)$/;
const AVATARS = 'https://cdn.bsky.app/';
const RESULT_LIMIT = 6;
const MIN_LENGTH = 3;
const DEBOUNCE_MS = 200;
const SEARCHING_MS = 400;
let actors = [];
let debounce;
let searching;
let pending;
let active = -1;
let lastQuery = input.value.trim();
let shownQuery = '';
let submitting = false;

const validHandle = (value) => value !== 'handle.invalid' && value.length <= 253 && HANDLE.test(value);

document.getElementById('handle-search-help').hidden = false;
input.setAttribute('role', 'combobox');
input.setAttribute('aria-autocomplete', 'list');
input.setAttribute('aria-controls', list.id);
input.setAttribute('aria-expanded', 'false');

function setStatus(visible, spoken = '') {
  // The arrow-key instruction is for screen readers; others see the count.
  status.replaceChildren(visible);
  if (spoken) {
    const extra = document.createElement('span');
    extra.className = 'sr-only';
    extra.textContent = ` ${spoken}`;
    status.append(extra);
  }
}

function stopSearch() {
  clearTimeout(debounce);
  clearTimeout(searching);
  debounce = undefined;
  pending?.abort();
  pending = undefined;
}

function dismiss() {
  stopSearch();
  active = -1;
  actors = [];
  input.removeAttribute('aria-activedescendant');
  input.setAttribute('aria-expanded', 'false');
  list.hidden = true;
  list.classList.remove('is-stale');
  list.replaceChildren();
}

function highlight(index, { scroll = true } = {}) {
  list.children[active]?.setAttribute('aria-selected', 'false');
  active = index;
  const option = list.children[active];
  if (!option) {
    input.removeAttribute('aria-activedescendant');
    return;
  }
  option.setAttribute('aria-selected', 'true');
  input.setAttribute('aria-activedescendant', option.id);
  if (scroll) option.scrollIntoView({ block: 'nearest' });
}

// A photo from Bluesky's image host, or the first letter of the name on an ink square.
function avatar(actor) {
  if (typeof actor.avatar === 'string' && actor.avatar.startsWith(AVATARS)) {
    const image = document.createElement('img');
    image.className = 'account-avatar';
    image.src = actor.avatar;
    image.alt = '';
    image.width = 32;
    image.height = 32;
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
    return image;
  }
  const initial = document.createElement('span');
  initial.className = 'account-avatar account-avatar-initial';
  initial.setAttribute('aria-hidden', 'true');
  initial.textContent = [...(actor.name || actor.handle)][0]?.toUpperCase() || '?';
  return initial;
}

function option(actor, index) {
  const item = document.createElement('li');
  item.id = `${list.id}-${index}`;
  item.setAttribute('role', 'option');
  item.setAttribute('aria-selected', 'false');
  const text = document.createElement('span');
  text.className = 'account-option-text';
  if (actor.name && actor.name.toLowerCase() !== actor.handle && actor.name.toLowerCase() !== `@${actor.handle}`) {
    const label = document.createElement('strong');
    label.dir = 'auto';
    label.textContent = actor.name;
    text.append(label);
  }
  const handle = document.createElement('span');
  handle.dir = 'ltr';
  handle.textContent = `@${actor.handle}`;
  text.append(handle);
  item.append(avatar(actor), text);
  return item;
}

// On a phone the keyboard covers the lower half of the screen. Bring the
// field to the top when its suggestions would open under it.
function keepInView() {
  const viewport = window.visualViewport;
  const visible = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
  if (list.getBoundingClientRect().bottom > visible) field.scrollIntoView({ block: 'start' });
}

function showMatches(query, found) {
  const seen = new Set();
  actors = [];
  for (const actor of found) {
    const handle = typeof actor?.handle === 'string' ? actor.handle.toLowerCase() : '';
    if (!validHandle(handle) || seen.has(handle)) continue;
    seen.add(handle);
    actors.push({ handle, name: typeof actor.displayName === 'string' ? actor.displayName.trim() : '', avatar: actor.avatar });
    if (actors.length === RESULT_LIMIT) break;
  }
  const wasOpen = !list.hidden;
  shownQuery = query;
  list.replaceChildren(...actors.map(option));
  list.classList.remove('is-stale');
  active = -1;
  input.removeAttribute('aria-activedescendant');
  list.hidden = actors.length === 0;
  input.setAttribute('aria-expanded', String(actors.length > 0));
  if (!actors.length) {
    setStatus('No matching accounts. You can still type your full handle.');
    return;
  }
  setStatus(actors.length === 1 ? '1 account found.' : `${actors.length} accounts found.`, 'Use the arrow keys to choose.');
  if (!wasOpen) keepInView();
}

async function search(query) {
  const controller = new AbortController();
  pending = controller;
  searching = setTimeout(() => {
    if (pending === controller) {
      list.classList.add('is-stale');
      setStatus('Searching…');
    }
  }, SEARCHING_MS);
  try {
    const url = new URL(directory);
    url.search = new URLSearchParams({ q: query, limit: '8' });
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
    showMatches(query, data.actors);
  } catch {
    if (pending === controller) {
      dismiss();
      setStatus('Suggestions are unavailable. You can still type your full handle.');
    }
  } finally {
    if (pending === controller) {
      clearTimeout(searching);
      pending = undefined;
    }
  }
}

function queueSearch() {
  if (submitting) return;
  const query = input.value.trim().replace(/^@+/, '');
  if (query === lastQuery) return;
  lastQuery = query;
  // Earlier suggestions stay until new ones replace them. A DID is used as typed.
  if (query.length < MIN_LENGTH || query.length > 64 || DID.test(query)) {
    dismiss();
    setStatus('');
    return;
  }
  stopSearch();
  debounce = setTimeout(() => {
    debounce = undefined;
    search(query);
  }, DEBOUNCE_MS);
}

function choose(index) {
  const actor = actors[index];
  if (submitting || !actor) return;
  input.value = actor.handle;
  lastQuery = actor.handle;
  form.requestSubmit();
}

input.addEventListener('input', (event) => {
  if (!event.isComposing) queueSearch();
});
input.addEventListener('compositionstart', stopSearch);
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
  setStatus(event.submitter?.value === 'deny'
    ? 'Returning to the connected app…'
    : 'Opening Bluesky sign-in…');
});
window.addEventListener('pagehide', dismiss);
window.addEventListener('pageshow', (event) => {
  if (!event.persisted || !submitting) return;
  submitting = false;
  input.readOnly = false;
  for (const button of submitButtons) button.removeAttribute('aria-disabled');
  dismiss();
  setStatus('');
});

// Keep focus on the field while a mouse or tap activates a suggestion.
list.addEventListener('mousedown', (event) => event.preventDefault());
list.addEventListener('mousemove', (event) => {
  const item = event.target.closest('[role="option"]');
  const index = item ? [...list.children].indexOf(item) : -1;
  if (index !== -1 && index !== active) highlight(index, { scroll: false });
});
list.addEventListener('click', (event) => {
  const item = event.target.closest('[role="option"]');
  if (item) choose([...list.children].indexOf(item));
});

input.addEventListener('keydown', (event) => {
  if (event.isComposing) return;
  if (event.key === 'Escape' || event.key === 'Tab') {
    if (event.key === 'Escape' && !list.hidden) event.preventDefault();
    dismiss();
    return;
  }
  if (list.hidden || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  const last = list.children.length - 1;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    highlight(event.key === 'ArrowDown' ? (active >= last ? 0 : active + 1) : (active <= 0 ? last : active - 1));
  } else if (event.key === 'Enter') {
    // The rows on screen may be for an earlier query. Then, and when a full
    // handle is typed that isn't among them, Enter signs in with what was typed.
    const typed = input.value.trim().replace(/^@+/, '').toLowerCase();
    const full = validHandle(typed) || DID.test(typed);
    const stale = shownQuery !== lastQuery || pending || debounce;
    if (full && (stale || !actors.some(({ handle }) => handle === typed))) {
      dismiss();
      return;
    }
    event.preventDefault();
    if (stale) {
      stopSearch();
      search(lastQuery);
      return;
    }
    // Enter takes the highlighted or only match. With several and none
    // highlighted, it points at the first instead of guessing.
    if (active !== -1) choose(active);
    else if (last === 0) choose(0);
    else {
      highlight(0);
      setStatus(`Choose one of ${last + 1} accounts.`, 'Use the arrow keys, then press Enter.');
    }
  }
});
