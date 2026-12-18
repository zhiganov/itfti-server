# Brief: contributors, live project names and connector parity

**For:** an agent working across `zhiganov/itfti-server` (this repo) and `zhiganov/itfti-website`. **Issues:** itfti-server#88, itfti-website#202, itfti-website#162. **Decision:** Artem, 2026-12-18, recorded on #88.

One brief, because the three issues overlap: all of them touch contributors, and #202 adds a notification that #88 must expose. Work in the slice order below. Each slice is one PR per repo. Merge the app side first wherever the server vendors it.

## Why

On 2026-12-18 Artem published his part in the ItFtI page (`at://did:plc:qewns4bnmsvy37msrd4ec32y/org.itfti.project/3n4whwydbl22u`) from zhgnv.com. Three problems showed up:

1. **The page's holder (citizeninfra.org) couldn't name him through the connector.** `project_publish` refused with "field 'contributors' is not allowed in a draft" (`src/projects.js:14` lists `contributors` and `readings` as fields only the editor changes).
2. **Nothing told the holder that someone says they worked on the page.** There was no notification and nothing in the editor (#202).
3. **Separately, the OFL guild page showed a project's old name after it was renamed.** `org.itfti.defs#projectRef` requires a saved copy of `name`, and several views show the copy instead of the live name (#162).

Artem decided that the connector does everything the app can, and that only the approval route may differ. The 2026-12-12 rule stands: irreversible actions and new theory-of-change diagrams are always approved in the browser (#67). Everything in this brief is a text-only change, so a connection with the chat grant gets an `approvalId`, and others get a `confirmUrl`.

## Slice 1: live project names (#162), app then server

1. **App.** Add one resolver, for example `app/src/project-ref.js`: given a `projectRef` (or a contribution or supports record), return the live project's `name` when `uri` is present and readable. Fall back to the saved `name` when `uri` is missing, or when the page is deleted or can't be read. Memoise per page load.
2. Use it in every view that shows a saved name today:
   - `app/src/guild-view.js:63`;
   - `app/src/guild-editor.js:130`;
   - `app/src/project-view.js:493` (`otherPartItem`).
   Confirmed contributions (`contributionItem`) already read the live record, so leave them.
3. **Server.** Vendor the resolver into `src/rules/` and record it in `src/rules/SOURCE.json`. Use it in:
   - `src/guilds.js:81` (`supportText`, so `guild_get`'s `shown.project` is live);
   - `src/confirm/guild-page.js:67` and `:87`.
4. **Keep the saved `name`.** The lexicon requires it, and it's the fallback. When a tool writes a new supports or contribution record, it already fetches the live name; keep doing so.
5. **Tests.** A record whose saved name differs from the live page shows the live name. A deleted page shows the saved name.

## Slice 2: contributors and readings through the connector (#88, part 1)

1. **New tool `project_contributors`** (server). Inputs: `projectUri` (must be in the signed-in account), `expectedCid`, and `add` and/or `remove` (handles or DIDs, up to 50 in total, as the app allows).
   - Resolve handles to DIDs with the same checks as the app's contributor picker (`app/src/contributor-picker.js`, `app/src/project-form.js:41`).
   - Refuse unknown accounts with a clear message.
   - Return the account, the before-and-after contributor list by name and handle (never DIDs alone), and `approvalId` or `confirmUrl` according to the connection's grant.
   - The write changes only `contributors`; every other field stays, using the same `InvalidSwap` guard.
2. **New tool `project_readings`.** Lets the holder choose which reconstructions by others show on the page (`readings`, up to 10 `{uri, cid}` strongRefs). Apply the same rules the app applies when a holder lists readings; find them where the app writes `readings` before coding. Return the titles and authors of the readings before and after.
3. **Keep `contributors` and `readings` out of `project_publish` drafts.** They stay "managed" there, so a draft can't silently drop them. The new tools are their only connector path.
4. **Docs.** Add both tools to impact-to-funding `docs/hosted-profile-mcp.md` and to the tool descriptions: show the preview, then wait for approval.

## Slice 3: confirming people who say they worked on a page (#202), server then app

1. **Index contribution records** (server). Add `src/index/contributionIndex.js`, following `supportsIndex.js`:
   - a Jetstream route for `org.itfti.contribution` (`src/index/jetstream.js`), plus backfill (`src/index/backfill.js`);
   - stored by `project.uri`.
   - Expose a read route: contributions pointing at the pages a DID holds, from accounts the page doesn't name.
   - Respect `moderation.js` (`suppressedDids`, `contributorHidden`).
2. **App API.** Add a matching call in `app/src/api.js` (vendored back into `src/rules/api.js`).
3. **Notifications** (`app/src/notifications.js`). Add a group for pages you hold. Each row says "[Name] says they worked on [page]: [role]", with a button "Name them as a contributor" that opens the editor with that person added and the change ready to review. Dismissing a row is stored on the device, like seen events. A dismissed record never shows as confirmed.
4. **Editor.** In the Contributors field, list the same people as suggestions ("Say they worked on this"), so adding one takes one click.
5. **Refactor for the server.** Split `notificationsFor` into a data function and its rendering, so the server can vendor the data part in slice 4.

## Slice 4: the rest of parity (#88, part 2)

1. **`notifications_list`** (server). Returns the same events as the app's Notifications page, from the vendored data function, as plain text with links. It is read-only.
2. **Shared work in group spaces** (`org.itfti.work`; see `app/src/shared-work.js` and `app/src/spaces.js`). Tools for members to read, add and remove shared work, with the app's membership checks. Read those modules first and write a short design note on the issue before coding: groups live on the Club's group host, not in a person's PDS.
3. **Organisation needs** (`org.itfti.need`) wait until the format leaves draft. Note it on #88 and leave it open for that.
4. **The rule.** Add a line to this repo's AGENTS.md and to itfti-website's: "A new app capability ships with its connector tool, or with an itfti-server issue for it."

## Done means

- Each slice is merged, deployed, and checked against production through the connector. For example:
  - `guild_get openfac.org` shows live names;
  - citizeninfra.org names zhgnv.com on the ItFtI page with `project_contributors`, and zhgnv.com's part then shows as confirmed;
  - the holder's Notifications list a new contribution record.
- Tests cover each new tool's refusals: wrong account, stale CID, unknown handle, over the limit.
- Post on each issue: which slice it closed, with links to the PRs.
