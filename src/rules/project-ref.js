import { suppressedDids } from './moderation.js';
import { PROJECT, recordRef } from './projects.js';

// A projectRef (in a supports, contribution or need record) keeps a copy of the
// project's name from the day it was written, because the lexicon requires one.
// Views show the live page's name instead, and fall back to the saved copy only
// when the ref has no page, or the page is gone, hidden or can't be read
// (itfti-website#162). itfti-server vendors this file.

// The name to show, given the live page record when it was read.
export function liveProjectName(ref, record) {
  const live = typeof record?.name === 'string' ? record.name.trim() : '';
  return live || ref?.name || '';
}

// A resolver for one page load (or one server request): it reads each project
// page once, however many refs point at it.
export function projectNames(api) {
  const reads = new Map();
  return function nameOf(ref) {
    const page = typeof ref?.uri === 'string' ? recordRef(ref.uri, PROJECT) : null;
    if (!page || suppressedDids.has(page.actor)) return Promise.resolve(liveProjectName(ref));
    if (!reads.has(ref.uri)) {
      reads.set(ref.uri, api.readProject(page.actor, page.key).then((result) => result?.record ?? null, () => null));
    }
    return reads.get(ref.uri).then((record) => liveProjectName(ref, record));
  };
}
