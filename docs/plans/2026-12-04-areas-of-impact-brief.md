# Brief: areas of impact as discovery tags (server side)

**For:** an agent working in this repository. A matching app brief is in
itfti-website `docs/briefs/2026-12-04-areas-of-impact.md`; this one ships
first, because the app reads what it adds.

## Why

Profiles and projects have an `areas` field, shown as "Areas of work". Artem
decided on 2026-12-04 to call them **areas of impact** and to use them as
tags that find similar profiles and projects. Tags stay free text, but are
normalised so the same tag matches across accounts. The record field keeps its
name, `areas`: published records don't change.

## The normalisation rule

Use exactly this, in one exported function (`normaliseArea`), and use it
everywhere areas are written or matched:

1. Unicode NFC.
2. Trim; collapse any run of whitespace to one space.
3. Lowercase with `toLowerCase()` (not locale-specific).
4. Empty after this: drop it.

A list of areas is normalised item by item, then de-duplicated keeping the
first. The lexicon limits still apply (up to 8 items, 80 graphemes each);
reject an item that is too long rather than cutting it.

Existing records hold areas as typed ("Access to services"). Never rewrite
them; normalise both sides when matching.

## Work

1. **Writes.** In `src/rules/profile.js`, normalise `areas` when building a
   record from fields, so agent-prepared updates store tags in the same form
   the app will. Error messages that say "Areas of work" say "Areas of
   impact" (`src/rules/draft.js` and anywhere else).
2. **Filter.** `GET /api/profiles?area=<tag>` returns profiles with an area
   whose normalised form equals the normalised `area`. It combines with `q`,
   `limit` and `cursor`. Add `area` to the `profile_search` MCP tool with the
   same meaning, and update its description ("areas of impact").
3. **Tag list.** `GET /api/areas` returns the tags in use across indexed,
   non-suppressed profiles: `{ areas: [{ area, count }] }`, normalised,
   sorted by count then name, at most 500. Same open CORS and caching as
   `/api/profiles`. Suppressed accounts never contribute.
4. **Projects later.** Projects aren't indexed yet (project pages slice 6).
   Add one line to the README saying that when they are, `area` and
   `/api/areas` must cover them with the same rule.
5. **README.** Document the `area` parameter, `/api/areas` and the rule.

## Check

- `npm test` passes, with tests for: the rule (case, spaces, NFC, empty,
  duplicates, too long); `area` matching an old record typed "Access to
  services"; `area` with `q`; a suppressed profile not counted in
  `/api/areas`; the MCP tool's `area`.
- Run the server locally against fixtures and show sample responses in the PR.

## Rules

- New branch from the latest `main`, open a PR, don't merge. `main`
  deploys to production on every push.
- Fictional data only. No writes to any real account.
- Plain, short sentences. No em dashes.
