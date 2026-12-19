import { el } from './dom.js';
import { validDid } from './profile.js';
import { validHandle } from './addresses.js';

// Find a Bluesky account by name or handle: an ARIA combobox over the public
// Bluesky typeahead (app.bsky.actor.searchActorsTypeahead). It suggests; it
// never decides. Choosing hands the caller the handle, and the caller resolves
// and verifies it as for a typed handle. A typed DID is accepted but never
// suggested or shown back.
const DEBOUNCE_MS = 200;
const SEARCHING_MS = 400;
let fieldCount = 0;

export { validHandle };

// The first letter of the name, or of the handle, stands in for a missing photo.
export function accountInitial(actor) {
  const source = (typeof actor?.displayName === 'string' && actor.displayName.trim()) || actor?.handle || '';
  return [...source][0]?.toUpperCase() || '?';
}

export function accountAvatar(actor, size = 32) {
  const avatar = typeof actor?.avatar === 'string' && actor.avatar.startsWith('https://') ? actor.avatar : '';
  return avatar
    ? el('img', { className: 'account-avatar', src: avatar, alt: '', width: size, height: size, loading: 'lazy', referrerpolicy: 'no-referrer' })
    : el('span', { className: 'account-avatar account-avatar-initial', 'aria-hidden': 'true' }, accountInitial(actor));
}

function suggestion(actor, id) {
  const name = typeof actor.displayName === 'string' ? actor.displayName.trim() : '';
  return el('li', { id, role: 'option', 'aria-selected': 'false', className: 'account-option', 'data-handle': actor.handle },
    accountAvatar(actor),
    el('span', { className: 'account-option-text' },
      name && name.toLowerCase() !== actor.handle && el('strong', { dir: 'auto' }, name),
      el('span', { dir: 'ltr' }, `@${actor.handle}`)));
}

export function accountField({
  label, name, value = '', help = '', required = false, placeholder = 'name.bsky.social', autocomplete = 'off',
  search, onChoose, limit = 6, minLength = 2, action = null,
}) {
  const id = name.replaceAll('.', '-');
  const listId = `${id}-suggestions-${++fieldCount}`;
  const helpId = `${id}-help`;
  const statusId = `${id}-search-status`;
  const errorId = `${id}-error`;
  const describedBy = [help && helpId, statusId].filter(Boolean);
  const input = el('input', {
    id, name, value, type: 'text', required, placeholder, autocomplete,
    spellcheck: 'false', autocapitalize: 'none', maxlength: '2048',
    role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': listId,
    'aria-describedby': describedBy.join(' '),
  });
  const list = el('ul', { id: listId, className: 'account-suggestions', role: 'listbox', 'aria-label': 'Matching Bluesky accounts', hidden: true });
  const status = el('p', { id: statusId, className: 'hint account-search-status', 'aria-live': 'polite' });
  const errorLine = el('p', { id: errorId, className: 'field-error', hidden: true });
  let actors = [];
  let timer;
  let searching;
  let pending;
  let active = -1;
  let lastQuery = value.trim();
  let shownQuery = '';

  function stop() {
    clearTimeout(timer);
    timer = undefined;
    clearTimeout(searching);
    pending?.abort();
    pending = undefined;
  }

  function close() {
    stop();
    active = -1;
    actors = [];
    input.removeAttribute('aria-activedescendant');
    input.setAttribute('aria-expanded', 'false');
    list.hidden = true;
    list.classList.remove('is-stale');
    list.replaceChildren();
  }

  // Escape hides the suggestions but keeps them, so ArrowDown can bring them back.
  function collapse() {
    stop();
    if (shownQuery !== lastQuery) {
      close();
      return;
    }
    highlight(-1);
    input.setAttribute('aria-expanded', 'false');
    list.hidden = true;
    list.classList.remove('is-stale');
  }

  function sayFound() {
    setStatus(actors.length === 1 ? '1 account found.' : `${actors.length} accounts found.`, 'Use the arrow keys to choose.');
  }

  function reopen({ first }) {
    if (actors.length && shownQuery === lastQuery) {
      list.hidden = false;
      input.setAttribute('aria-expanded', 'true');
      sayFound();
      if (first) highlight(0);
      keepInView();
    } else if (lastQuery.length >= minLength && lastQuery.length <= 64 && !validDid(lastQuery) && !pending && !timer) {
      run(lastQuery);
    }
  }

  // A second Escape clears the field, as in the ARIA combobox pattern.
  function clearField() {
    input.value = '';
    lastQuery = '';
    close();
    clearError();
    setStatus('');
    input.dispatchEvent(new Event('input', { bubbles: true }));
  }

  function setStatus(visible, spoken = '') {
    // The arrow-key instruction is for screen readers; others see the count.
    status.replaceChildren(visible, spoken && el('span', { className: 'sr-only' }, ` ${spoken}`));
  }

  function clearError() {
    errorLine.hidden = true;
    errorLine.textContent = '';
    input.removeAttribute('aria-invalid');
    input.setAttribute('aria-describedby', describedBy.join(' '));
  }

  function showError(message) {
    close();
    setStatus('');
    errorLine.textContent = message;
    errorLine.hidden = false;
    input.setAttribute('aria-invalid', 'true');
    input.setAttribute('aria-describedby', [errorId, ...describedBy].join(' '));
    input.focus();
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

  function choose(index) {
    const actor = actors[index];
    if (!actor) return;
    input.value = actor.handle;
    lastQuery = actor.handle;
    close();
    setStatus('');
    input.focus();
    onChoose?.(actor.handle, actor);
  }

  // On a phone the keyboard covers the lower half of the screen. Bring the
  // field to the top when its suggestions would open under it.
  function keepInView() {
    const viewport = window.visualViewport;
    const bottom = list.getBoundingClientRect().bottom;
    const visible = viewport ? viewport.offsetTop + viewport.height : window.innerHeight;
    if (bottom > visible) element.scrollIntoView({ block: 'start' });
  }

  async function run(query) {
    const controller = new AbortController();
    pending = controller;
    searching = setTimeout(() => {
      if (pending === controller) {
        list.classList.add('is-stale');
        setStatus('Searching…');
      }
    }, SEARCHING_MS);
    try {
      const found = await search(query, controller.signal);
      if (pending !== controller) return;
      const seen = new Set();
      actors = found.map((actor) => ({ ...actor, handle: typeof actor?.handle === 'string' ? actor.handle.toLowerCase() : '' }))
        .filter(({ handle }) => {
          if (!validHandle(handle) || seen.has(handle)) return false;
          seen.add(handle);
          return true;
        }).slice(0, limit);
      const wasOpen = !list.hidden;
      shownQuery = query;
      list.replaceChildren(...actors.map((actor, index) => suggestion(actor, `${listId}-${index}`)));
      list.classList.remove('is-stale');
      active = -1;
      input.removeAttribute('aria-activedescendant');
      list.hidden = actors.length === 0;
      input.setAttribute('aria-expanded', String(actors.length > 0));
      if (actors.length) {
        sayFound();
        if (!wasOpen) keepInView();
      } else setStatus('No matching accounts. You can still type a full handle.');
    } catch {
      if (pending === controller) {
        close();
        setStatus('Suggestions are unavailable. You can still type a full handle.');
      }
    } finally {
      if (pending === controller) {
        clearTimeout(searching);
        pending = undefined;
      }
    }
  }

  function queue() {
    clearError();
    const query = input.value.trim().replace(/^@+/, '');
    if (query === lastQuery) return;
    lastQuery = query;
    // Earlier suggestions stay until new ones replace them. A DID is used as typed.
    if (query.length < minLength || query.length > 64 || validDid(query)) {
      close();
      setStatus('');
      return;
    }
    stop();
    timer = setTimeout(() => { timer = undefined; run(query); }, DEBOUNCE_MS);
  }

  input.addEventListener('input', (event) => { if (!event.isComposing) queue(); });
  input.addEventListener('compositionend', queue);
  input.addEventListener('keydown', (event) => {
    if (event.isComposing) return;
    if (event.key === 'Escape') {
      if (!list.hidden) {
        event.preventDefault();
        collapse();
      } else if (input.value) {
        event.preventDefault();
        clearField();
      }
      return;
    }
    if (event.key === 'Tab') {
      close();
      return;
    }
    if (list.hidden) {
      // ArrowDown brings back the last suggestions with the first highlighted;
      // Alt+ArrowDown brings them back without highlighting.
      if (event.key === 'ArrowDown') {
        event.preventDefault();
        reopen({ first: !event.altKey });
      }
      return;
    }
    const last = list.children.length - 1;
    if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault();
      highlight(event.key === 'Home' ? 0 : last);
    } else if (event.key === 'ArrowDown' && event.altKey) {
      event.preventDefault();
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(event.key === 'ArrowDown' ? (active >= last ? 0 : active + 1) : (active <= 0 ? last : active - 1));
    } else if (event.key === 'Enter') {
      // The rows on screen may be for an earlier query. Then, and when a full
      // handle is typed that isn't among them, Enter uses what was typed.
      const typed = input.value.trim().replace(/^@+/, '').toLowerCase();
      const full = validHandle(typed) || validDid(typed);
      const stale = shownQuery !== lastQuery || pending || timer;
      if (full && (stale || !actors.some(({ handle }) => handle === typed))) {
        close();
        return;
      }
      event.preventDefault();
      if (stale) {
        stop();
        run(lastQuery);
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
  // Keep focus in the field while a pointer picks a suggestion.
  list.addEventListener('mousedown', (event) => event.preventDefault());
  list.addEventListener('mousemove', (event) => {
    const option = event.target.closest('[role="option"]');
    const index = option ? [...list.children].indexOf(option) : -1;
    if (index !== -1 && index !== active) highlight(index, { scroll: false });
  });
  list.addEventListener('click', (event) => {
    const option = event.target.closest('[role="option"]');
    if (option) choose([...list.children].indexOf(option));
  });
  input.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== input) close(); }, 0));

  // An action button (such as Add) sits beside the field; the list opens under the field alone.
  const control = action
    ? el('div', { className: 'account-row' }, el('div', { className: 'account-combo' }, input, list), action)
    : [input, list];
  const element = el('div', { className: 'field account-field' },
    el('label', { for: id }, label), control, errorLine,
    help && el('p', { id: helpId, className: 'hint' }, help), status);
  return {
    element, input, showError,
    // One live region per field: the caller's own messages go here too.
    announce: (message) => setStatus(message),
    clear: () => { input.value = ''; lastQuery = ''; close(); clearError(); setStatus(''); },
  };
}
