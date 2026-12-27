# itfti-server

The hosted server behind `mcp.itfti.org`. It serves ItF profiles and browser-confirmed project publishing in people's own ATProto accounts:

- **Public profile and project index.** It collects published profiles and projects from the network so they can be listed and searched. Projects are indexed whether or not their account has a profile.
- **Profile MCP.** Coding agents can read, prepare and publish a person's profile after they sign in with their own Bluesky account. The MCP needs sign-in for every call, reads included. Public profiles and projects stay readable without sign-in in [the app](https://app.itfti.org) and through the index API (`GET /api/profiles`, `/api/projects`, `/api/areas` and the others below). Browser confirmation is the default. A person can opt in to approving updates to their existing profile in their MCP client.
- **Project MCP.** Agents can list a person's projects and prepare project or theory-of-change changes. Writes need approval in the browser, or in the connected app for text-only changes when the person opted in at sign-in.

Profiles stay in each person's own account. The server keeps an index of public records and the sign-in sessions people create through the MCP. It never stores private evidence.

Status: available at **https://mcp.itfti.org**, with sign-in enabled. Live OpenCode checks on 2 December 2026 verified public reads, confirmed profile updates, session persistence across a restart, wrong-account refusal and the anonymous MCP rate limit. Since #85 the MCP needs sign-in for every call, so its reads are no longer anonymous. The MCP 2025-11-25 migration is deployed and verified; other launch checks remain incomplete. See the [verification record](docs/verification-2026-12-02.md).

The decision and scope are on [impact-to-funding #168](https://github.com/zhiganov/impact-to-funding/issues/168), and the build plan is in [docs/plans](docs/plans/).

Related:

- [itfti-website](https://github.com/zhiganov/itfti-website): itfti.org and the profile app at app.itfti.org.
- [impact-to-funding](https://github.com/zhiganov/impact-to-funding): the ItF skill and its local library MCP.
- [Avails](https://github.com/Citizen-Infra/avails): the source of the MCP sign-in design this server reuses.

## The MCP tools

The in-tree MCP endpoint implements **`2025-11-25`** at `POST /mcp` (JSON-RPC over HTTP, no streaming).

Initialization can omit the protocol-version header. Subsequent requests must send:

```http
MCP-Protocol-Version: 2025-11-25
Accept: application/json, text/event-stream
```

Missing or unsupported versions receive HTTP 400. JSON-RPC batches are also refused with 400: they are not part of this protocol revision. `ping` returns an empty result; GET and DELETE with valid headers return 405.

Native clients can omit `Origin`. A supplied Origin must match the configured public origin, or the request receives 403.

Every MCP request needs a valid access token, including `initialize`, `tools/list`, notifications and the read tools ([#85](https://github.com/zhiganov/itfti-server/issues/85)). This makes Claude.ai, ChatGPT and other clients start OAuth sign-in when the connector is added, instead of connecting anonymously and failing at the first write. A request without a token, or with an invalid or expired one, receives 401 before anything else is checked:

```http
WWW-Authenticate: Bearer resource_metadata="https://mcp.itfti.org/.well-known/oauth-protected-resource", scope="atproto repo:org.itfti.profile repo:org.itfti.project repo:org.itfti.theoryOfChange repo:org.itfti.funding repo:org.itfti.contribution repo:org.itfti.group repo:org.itfti.supports"
```

An invalid or expired token gets the same challenge with `, error="invalid_token"` added. The OAuth endpoints (`/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/mcp/register`, `/mcp/authorize`, `/mcp/token`, the JWKS), the consent, sign-in and confirmation pages, `/api/*` and `/health` stay public. So does `OPTIONS` on every route. Public data stays readable without sign-in in the app and through the index API (`/api/*`).

Each tool in `tools/list` has a short `title` (top level and in `annotations`) and `annotations.readOnlyHint` and `annotations.destructiveHint`: reads are read-only, and removals, `project_move` and `project_confirm` (which applies removals too) are destructive. Each tool also carries `securitySchemes: [{ "type": "oauth2", "scopes": [...] }]`, top level and in `_meta`, for ChatGPT (OpenAI Apps SDK): the read and list tools name `atproto`, and the tools that prepare or apply writes add the collections they write. When a signed-in connection's Bluesky grant lacks a permission a write needs (a sign-in from before that permission was added), the tool result keeps its "sign in again" message, is marked `isError`, and adds `_meta["mcp/www_authenticate"]`: a `Bearer error="insufficient_scope"` challenge with the full `scope`, the `resource_metadata` address and the message as `error_description`. It is a tool result rather than HTTP 403, because the gap is found while the tool runs and every client should still show the message.

The [dated live verification record](docs/verification-2026-12-02.md) separates the earlier `2025-03-26` checks from the migrated deployment. The [migration assessment](docs/mcp-protocol-assessment-2026-12-02.md) explains the chosen revision. [Issue #7](https://github.com/zhiganov/itfti-server/issues/7) is resolved.

Every tool needs sign-in. The second column says what more it needs.

| Tool | Needs | What it does |
| --- | --- | --- |
| `profile_get` | Sign-in | Reads one published profile by Bluesky handle or DID, with the person's Bluesky display name. |
| `profile_search` | Sign-in | Searches the public index by text, including display names, and areas of impact. |
| `project_get` | Sign-in | Reads one project by `at://` URI from its account, with its newest theory of change (as text and record) and its earlier versions. A moved project returns only where it moved. |
| `funding_search` | Sign-in | Who funds what: awarded funding across ItFtI as projects state it, filtered by funder host, year or kind, with amounts only as stated. Read-only. |
| `project_search` | Sign-in | Searches the public project index by text and areas of impact, with each project's app link, status and whether it is unclaimed. Includes accounts without a profile. Leaves out moved projects. |
| `profile_prepare_update` | Sign-in | Returns the account, candidate, exact diff and current `expectedCid`. A connection with text publishing can receive a one-use `updateId` for first publication or an edit. Legacy grants still cover edits. Does not write. |
| `profile_publish_update` | Sign-in, plus a publishing grant | Publishes the exact reviewed `updateId`. Returns a public profile link after reading the write back. |
| `profile_publish` | Sign-in | Stores a pending action for a prepared candidate and returns a `confirmUrl`. The person must confirm before anything is written to their account. |
| `profile_unpublish` | Sign-in | Prepares removal by `expectedCid`. Returns the removal diff and an `approvalId` for a connection with text publishing, or a browser `confirmUrl`. |
| `profile_confirm_removal` | Sign-in, plus a text publishing grant | Removes the reviewed profile after the person explicitly approves its `approvalId` in chat. |
| `profile_revoke_publishing` | Sign-in | Revokes publishing permission for this connection while leaving it signed in. |
| `profile_sign_out` | Sign-in | Signs the account out of ItFtI and reports separately whether Bluesky acknowledged revocation. |
| `project_list` | Sign-in | Lists projects held in your account and their theory versions, with current CIDs. Unclaimed projects include inferred theories. A guild's theories belong to no project, so they are left out here: `guild_get` lists them. |
| `project_publish` | Sign-in | Validates a local project draft and returns its account, fields or diff and theory text. A draft with `guildUri` (only `format`, `guildUri` and a stated `theoryOfChange`) prepares the signed-in account's guild's own theory of change or flywheel, pointing at the current `org.itfti.group` record; it is always approved in the browser. Returns an `approvalId` for eligible text changes or a browser `pendingId` and `confirmUrl`. Does not write. |
| `project_unpublish` | Sign-in | Prepares removal by project `key` and `expectedCid`. Required `includeTheories` chooses whether to remove the listed theories too. Does not write. |
| `theory_unpublish` | Sign-in | Prepares removal of a listed theory by `key` and `expectedCid`, a project's or the guild's. Does not write. |
| `project_confirm` | Sign-in, plus a text publishing grant | Applies a reviewed text-only project, funding, contribution, guild or support publication, edit or removal after the person explicitly approves its `approvalId` in chat. |
| `funding_list` | Sign-in | Lists funding entries in your account, optionally for one project, with keys and current CIDs. |
| `funding_publish` | Sign-in | Prepares a funding entry for a project in your account, or an edit of one by `key` and `expectedCid`. Returns the account, the entry as the project page will show it, and an `approvalId` for a connection with text publishing or a browser `confirmUrl`. An unclaimed project needs an evidence link. Does not write. |
| `funding_unpublish` | Sign-in | Prepares removal of a funding entry by `key` and `expectedCid`. Does not write. |
| `contribution_list` | Sign-in | Lists the parts you published in projects (`org.itfti.contribution` records), optionally for one project page, with keys and current CIDs. |
| `contribution_publish` | Sign-in | Prepares your part in a project page held by any account, or a change to it by `key` and `expectedCid`. One part per project page. Returns the part as your profile and the project page will show it: "Confirmed" only when the project names you. Returns an `approvalId` for a connection with text publishing or a browser `confirmUrl`. Does not write. |
| `contribution_unpublish` | Sign-in | Prepares removal of your part by `key` and `expectedCid`. Does not write. |
| `notifications_list` | Sign-in | Lists what involves the signed-in account, as the app's Notifications page shows it, in its groups: Waiting for you, Waiting for someone else, People who say they worked on your projects, Projects that list your reconstruction, Projects that name you. Each event has its sentence, links, date and, for a step, the app page that does it. Rows dismissed in the app and seen marks stay on that device, so they aren't reflected. Reads the public index, which can take a few minutes to show a change. Does not write. |
| `guild_get` | Sign-in | Reads a guild: the `org.itfti.group` record and its `org.itfti.supports` records, validated, ongoing first, each with its row in words as the guild page shows it. Reads the signed-in account's guild, or any account's by handle or DID (`actor`). Also returns the guild's current theory of change and flywheel and their earlier versions, as the guild page shows them. Returns keys and current CIDs. |
| `guild_publish` | Sign-in | Prepares the signed-in account's guild page: creates or edits `org.itfti.group/self` with the given `guild` fields (name, summary, areas, links, supportProfile, reports). An edit keeps the fields left out, and `""` or `[]` clears an optional one. Returns an `approvalId` for a connection with text publishing or a browser `confirmUrl`. Does not write. |
| `guild_unpublish` | Sign-in | Prepares removal of the guild record by `expectedCid`. Its supports stay until they are removed. Does not write. |
| `support_publish` | Sign-in | Prepares a statement that the guild supports a project page, given by its `at://` URI or app link (handle or DID form), with what it covers and `since` and `until` months; or an edit of a support by `key` and `expectedCid`. The project is stored by DID, with its page's name. Supports are one-sided: the project hasn't confirmed them. Does not write. |
| `support_end` | Sign-in | Prepares ending a support by `key` and `expectedCid`: status `ended`, until the first day of this month (UTC) unless it already ended earlier, as in the app. Does not write. |
| `support_unpublish` | Sign-in | Prepares removal of a support by `key` and `expectedCid`. Does not write. |
| `project_offer` | Sign-in | Prepares an offer of a project page, by `key` and `expectedCid`, to another `account` (a handle or DID), or withdraws it with `null`. Returns the start link to send. Does not write. |
| `project_move` | Sign-in | Prepares marking a page moved to `newProjectUri`, the page the offered account started from it. Optional `removeLeftBehind` also removes its theory versions and funding entries, except theories the new page keeps as a reading. Can't be undone. Does not write. |
| `project_contributors` | Sign-in | Prepares a change to the people a project page names, by `key` and `expectedCid`: `add` and `remove` take handles or DIDs, up to 50 in all. Each handle is resolved and checked both ways, a DID must be an account Bluesky can find, and each person is stored by DID. Returns the people added and removed and the list after the change, by name and handle, and an `approvalId` for a connection with text publishing or a browser `confirmUrl`. Approval changes only `contributors`. Does not write. |
| `project_readings` | Sign-in | Prepares which reconstructions by others a project page shows, by `key` and `expectedCid`: `show` and `hide` take `at://` URIs of `org.itfti.theoryOfChange` records (handle or DID form). A reconstruction must be readable, inferred, by another account, and about this page or the page it started from; it is listed at its current version. Up to 10. Returns the titles and authors shown, no longer shown and after the change, and an `approvalId` or a browser `confirmUrl`. Approval changes only `readings`. Does not write. |
| `project_publish_wait` | Sign-in | Waits up to 50 seconds for a browser decision on a `pendingId`, bound to the same account and connection. Does not write. |

### Publish a project from an agent

Sign-in asks for `atproto`, `repo:org.itfti.profile`, `repo:org.itfti.project`
and `repo:org.itfti.theoryOfChange`. To approve text writes in chat, choose
**In [the app]** under "Where do you want to approve changes to your ItFtI
records?" at sign-in. New theory-of-change diagrams and `project_move` always
need browser approval. Stop chat approval with `profile_revoke_publishing`, or
for every app at once at `/auth/chat-approval` in a signed-in browser. Connections with the earlier grant retain permission to edit an
existing profile. A session that lacks project scopes must sign in again.
Sign-in also asks for `repo:org.itfti.funding`, for the funding tools. A
connection that signed in before must sign in again before its first funding
write; its project permissions keep working until then.
Sign-in also asks for `repo:org.itfti.contribution`, for the contribution
tools. A part needs only that permission, so a contributor who holds no project
can confirm their part. A connection that signed in before must sign in again
before its first contribution write.
Sign-in also asks for `repo:org.itfti.group` and `repo:org.itfti.supports`,
for the guild tools ([#84](https://github.com/zhiganov/itfti-server/issues/84)).
A connection that signed in before must sign in again before its first guild
or support write: the browser page asks it to, and `project_confirm` answers
with the `insufficient_scope` challenge. Nothing is written until then.
It doesn't ask for the app's permissions for groups' shared work
(`space:org.itfti.work`) or Certified's organisation profile
(`repo:app.certified.*`): the MCP has no tools for those.

Call `project_publish` with a `draft` object in the
`itf.project-draft/0.1-local` format. It can include project fields, a
`theoryOfChange`, or both, and a `funding` list. Funding entries are written
after the project, one record each, and need the funding permission. Use
`projectUri` to edit a project in the signed-in
account. A theory without project fields needs an existing `projectUri`.
Show the returned account and exact preview. If an `approvalId` is returned,
ask the person to approve in chat before calling `project_confirm`. If a
`confirmUrl` is returned, the person approves in their browser. A draft with a
new theory-of-change diagram uses this browser path. Edits preserve
`contributors`, `readings`, `movedTo` and `createdAt`, which a draft cannot carry.
Change the first two with `project_contributors` and `project_readings`; a
draft lists `readings` only when it starts a page from an offered one.

Use `project.unclaimed: true` for a project you don't run. The draft can then
include a theory with `view: "inferred"`. A theory-only draft can point to an
existing unclaimed project in your account. Edits keep the current flag unless
the draft sets it explicitly. Ordinary projects take stated theories only.

The confirmation page leads with the public project preview and shows edits
as plain Before and After values. For an unclaimed page, it shows who made it
and where to ask to claim it or have it removed. The theory text, uncertainty
and support-label qualification come before the diagram. A collapsed **Exact
record** section below the controls keeps the full audit data. The page offers
approval, cancellation and an **Ask for changes** note of up to 1,000
characters. Requesting changes closes the action without writing. Every
confirmation names the app that prepared it, and every result page says the
app has been told and the tab can be closed. Confirmation and message pages
use the sign-in stylesheet (`src/auth/sign-in-assets/sign-in.css` and
`confirm.css`), so they follow itfti-website's DESIGN.md.

Call `project_publish_wait` with the returned `pendingId`. It holds the request
for up to 50 seconds. On `still_waiting`, call again only after that response.
On `changes_requested`, show the person's note as feedback, revise the draft
and prepare a new confirmation. Stop on `approved`, `partial`, `cancelled` or
`expired`. Decisions stay available until the original ten-minute expiry.
Signing out revokes pending actions and their retained decisions.

Approval writes the project first, then a new theory with the project's URI
and current CID. Edits and removals use `swapRecord`; a changed version is
never overwritten. Writes are read back before success is reported. If the
project succeeds but the theory cannot be confirmed, the page offers a fresh
browser confirmation to retry the theory alone. That retry keeps its key and
checks for a completed earlier write before sending another create.

`project_unpublish` previews the exact project and optional theory versions to
delete. `theory_unpublish` removes one listed theory. Both include eligible
inferred theories for unclaimed projects and leave readings in other people's
accounts untouched. The result links to
`https://app.itfti.org/project/<handle>/<key>`, or `/project/<did>/<key>` when
the server doesn't know the account's handle. Both forms open the page, as do
old DID links. Removing a project does not keep that public page available.

### Handing a page over

A page moves to another account in three approved steps, as in the app
([design](https://github.com/zhiganov/itfti-website/blob/main/docs/design/project-handover-design.md)):

1. The holder calls `project_offer`. The page gets `offeredTo`. Nobody is
   notified: the result gives a start link to send.
2. The offered account calls `project_publish` with a draft whose `project`
   has `movedFrom` set to the old page and no `projectUri`. The server checks
   the offer again before writing. The new page keeps the old page's
   contributors, and its readings unless the draft lists its own.
3. The holder calls `project_move` with the new page's URI. It checks that
   the offer, the new page's `movedFrom` and the move all agree, writes
   `movedTo` and clears `offeredTo`.

### Publish a guild from an agent

The guild tools write the same records as the app's guild editor
([itfti-website#162](https://github.com/zhiganov/itfti-website/issues/162)),
with its rules (the vendored `src/rules/guilds.js` and `api.js`). Call
`guild_get` to show the current guild and its supports before preparing a
change. Each change is text only, so a connection that opted in to chat
approval gets an `approvalId` for `project_confirm`, removals included, as for
projects; otherwise the person approves at the `confirmUrl`. Writes swap on the
CID read when the change was prepared and are read back before success is
reported. The confirmation page draws the guild and each support row as the
guild page does ("Since March 2026", "Covers: ...", an Ended badge), and says
that supports are one-sided: the projects haven't confirmed them.

A guild's own theory of change and flywheel
([itfti-website#178](https://github.com/zhiganov/itfti-website/issues/178))
come through `project_publish` as a draft with `guildUri` (the signed-in
account's `at://<did>/org.itfti.group/self`) and only a stated
`theoryOfChange`. The theory's `project` is the strong reference of the guild
record read when it was prepared; if the guild record changes before approval,
nothing is written. It has a diagram, so the person always approves it at the
`confirmUrl`, which needs the guild's approval and `repo:org.itfti.theoryOfChange`.
`theory_unpublish` removes a version, and `guild_get` lists them for any account.

### Confirmation diagram assets

There was no asset build pipeline. `npm ci` now runs `build:confirm-assets`
through `postinstall`. It uses pinned esbuild to bundle the local diagram
entry, the small Copy link script for handover start links, and dynamically loaded Mermaid `12.4.1` chunks under
`node_modules/.itfti-project-confirm/public/`. No CDN is used, and generated
files are not committed. The build dependencies are runtime dependencies so
production installs that omit development packages still build the assets.

The diagram uses strict security, left-to-right above 720px and top-to-bottom
at 720px and below. It has its own scrolling box. A load or drawing failure
leaves the text available with a message. Only confirmation pages allow inline
styles. The project page permits scripts from this server only; sign-in and
OAuth pages keep their own stricter style policy.

Project rules, lexicons and the text/diagram generator are pinned from
`itfti-website`. `src/rules/SOURCE.json` records each file's hash and any
per-file upstream commit that differs from its default pin. Profile, draft,
project and project-draft rules are exact upstream copies, including area normalization.

### Approve an update in OpenCode

At sign-in, check **Allow this app to publish updates to my ItFtI profile** if you trust the client to show you the account and exact changes and ask for your approval. Leave the box unchecked to keep browser confirmation. Select **Continue** to sign in. Existing connections need fresh consent before they can publish an update from chat.

Review the diff in OpenCode and say **publish** when it matches what you want. The client uses the `updateId` from the draft. That ID expires after ten minutes and can be used once, by the connection that prepared it. If the profile has changed, review a newly prepared draft before publishing. An uncertain save should be checked by reading the profile before making another attempt.

The publishing grant delegates write authority to the client. The server can verify the grant, the exact prepared draft and the profile revision; it relies on the client to ask the person before calling the tool. To remove the grant, ask OpenCode to call `profile_revoke_publishing`, or open `/auth/chat-approval` in a signed-in browser. Full sign-out also removes grants from all connections for that account.

`profile_sign_out` clears the account's ItFtI connections, browser sessions and pending actions even if Bluesky is unavailable. `signedOut` reports the local result. `remoteRevocation` is `acknowledged`, `failed` (a provider error response), or `unconfirmed`; the existing `remoteRevoked` flag is true only when the provider acknowledged revocation and no earlier tracked attempt remains unconfirmed. An acknowledgment does not prove that grants ItFtI no longer holds have disappeared. You can remove remaining ItFtI grants in Bluesky’s Connected Apps. Signing out of the browser alone still clears only that browser session.

A successful Bluesky reauthorization replaces the saved account credentials and attempts to revoke the superseded grant. A failed replacement or provider cleanup does not discard the working sign-in.

### Confirm a write in the browser

This is the default for every write, and the only path for connections that haven't opted in to text publishing, for connections with the earlier updates-only grant (first publication and removal), and for new theory-of-change diagrams.

1. The agent calls `profile_publish` or `profile_unpublish`. The server stores a pending action and returns a `confirmUrl`. The link works once and expires after 10 minutes.
2. The person opens the link in their browser. If they are not signed in, they sign in with Bluesky. It must be the same account the change was prepared for. Otherwise the page says so and offers a way to sign in with another account.
3. The page names the account and the app that prepared the change, and says when the link expires. It shows the profile as it will read and, for an edit, each changed field as plain Before and After values in the editor's words. A line above the buttons says whether the change can be undone. The account server, the current version and the full record are in a collapsed **Exact record** section.
4. The person clicks **Publish profile** (or **Remove profile**). The server checks that the profile has not changed since it was prepared, writes it to the person's own account server with their session, reads it back and checks it.

These confirmation links require the person's browser session.

## Areas of impact

The record field is still `areas`. When areas are supplied, the server applies
Unicode NFC, trims each tag, collapses whitespace to one space, then lowercases
it with `toLowerCase()`. Empty tags are dropped. Duplicates keep their first position.
The existing limits apply after normalization: up to 8 tags, each at most
80 graphemes and 800 UTF-8 bytes. Oversized tags are rejected.

Existing records keep their original text. Reads normalize tags for matching
without changing the stored record. Agent updates that omit `areas` preserve
the current area array. Supplying `areas: []` clears it.

- `GET /api/profiles?area=Access%20to%20services` filters by the whole normalized
  tag, rather than a substring. Combine `area` with `q`, `limit` and `cursor`.
  A blank area filter is ignored.
- `profile_search` accepts the same optional `area` string alongside `q` and
  `limit`.
- `GET /api/areas` lists tags across indexed, non-suppressed profiles. Each
  profile counts once per tag, even if its old record repeats the tag.
  Counts are highest first, then names ascending. At most 500 tags are returned.

A fictional tag-list response:

```json
{
  "areas": [
    { "area": "access to services", "count": 2 },
    { "area": "repair", "count": 1 }
  ]
}
```

Both public endpoints use open CORS and the same ETag-based conditional GET
behavior. Suppressed accounts never contribute to the filter or tag list.

Projects use the same rule:

- `GET /api/projects?area=repair` lists indexed projects whose own `areas`
  contain the whole normalized tag, newest first (`updatedAt`, else
  `createdAt`). It takes `q`, `limit` (1 to 100, default 20) and `cursor` like
  `/api/profiles`. `q` matches the project name and summary, the holder's
  handle and display name, and tags. Each entry has `uri`, `did`, `key`,
  `handle`, `displayName`, `record` and `cid`.
- Four exact filters say who needs to act: `offeredTo=<did>` (pages offered
  to an account in a handover), `movedFrom=<at:// project URI>` (pages
  started from a page), `contributor=<did>` (projects that name an
  account) and `readingsBy=<did>` (projects whose `readings` list a theory
  of change in that account, that is, a reconstruction it wrote). They combine with each other and with `q` and `area`. A value
  that isn't a DID or a project URI matches nothing.
- Projects held by accounts without an ItFtI profile are included. Moved
  projects (`movedTo`) and suppressed accounts are left out.
- `project_search` takes the same `q`, `area` and `limit`.
- `GET /api/areas` counts each listed project once per tag, added to the
  profile counts.

## Funders

`GET /api/funders/<host>` lists the awarded funding that projects state for one
funder, newest first (year, then when written), with `limit` (1 to 100,
default 20) and `cursor`. The host is the funder's https website host,
lowercased and without `www.`, such as `riverside-trust.example`. The answer
is `{ funder: { host, name, website }, entries, cursor }`; `funder` is null
when no entry matches. `name` and `website` (an origin) are what projects give:
entries from projects that run their own page count first, then the most
common value, then the newest, so one record can't rename a funder. Each entry
has `uri`, `did`, `handle`, `outcome` (always `awarded`), `project` (`uri`,
`key`, `name`, `unclaimed`, `status` and the first line of its `summary`),
`programme`, `year`, `kind` and `evidence`. There are no amounts and no
totals.

`GET /api/funding` is who funds what (itfti-website#220): every awarded entry
across ItFtI, newest first, a page at a time (`limit` 1 to 100, default 20,
and `cursor`), filtered by `funder` (a website host), `year` and `kind`. The
answer is `{ entries, total, cursor, filters }`. Each entry has `uri`, `did`,
`handle`, `funder` (`host`, and `name` and `website` by the same consensus as
above), `project` (`uri`, `key`, `name`, `unclaimed`), `programme`, `year`,
`kind`, `amount` (`{ value, currency }` as the project stated it, or null) and
`evidence`. `filters` lists the funders (A to Z), years and kinds there are,
with no counts. Amounts are never estimated or added up.
`GET /api/funding/download.json` and `GET /api/funding/download.csv` return
every row as a file, each with its record address, so every number can be
checked against its source. The CSV prefixes a cell that could start a
spreadsheet formula with an apostrophe.

An entry shows only while its project is in the project index: in the same
account as the funding record, not moved, and not suppressed. On an unclaimed
project, only entries with an evidence link show, as on the project page.
Accounts without an ItFtI profile are included. These are statements by the
project, not confirmed by the funder. The design is in itfti-website
`docs/design/funder-pages-design.md`.

## Guild supports

`GET /api/supports?project=<at:// URI>` lists the guilds that say they support
one project page (itfti-website#162). `project` must be an
`org.itfti.project` record URI with a DID authority, such as
`at://did:plc:.../org.itfti.project/<key>`; anything else is a 400. The
answer is `{ supports }`, at most 50 entries, one per guild account: its
ongoing and newest `org.itfti.supports` record for that page. Ongoing
supports come first, then ended ones (`status: "ended"` or a `periodEnd`
in the past), newest first within each. Each entry has `uri` (the supports
record), `did`, `handle`, `displayName`, `guild` (`name`, which can be empty,
and the first line of its `summary`) and `record`. No match is
`{ supports: [] }`.

Only supports whose `project.uri` names a project page by DID are found.
Accounts whose `org.itfti.group/self` record is missing or invalid are
indexed but left out, as are suppressed accounts and pages held by them.
The project page is not checked against the project index. Supports are
one-sided: the project hasn't confirmed them.

## People who say they worked on a project

`GET /api/contributions?holder=<DID>` lists people who say they worked on a
project page `holder` holds, but whom the page doesn't name yet
(itfti-website#202). `holder` must be a DID; anything else is a 400. The
answer is `{ contributions }`, at most 200 entries, newest first by the
record's `updatedAt`, else its `createdAt`. Each entry has `did`, `handle`
and `displayName` (the person who wrote it), `uri` (the
`org.itfti.contribution` record), `cid` and `record`; `record.project.uri` is
the page. No match is `{ contributions: [] }`.

Only records that validate and whose `project.uri` names an
`org.itfti.project` page by DID are indexed. A page counts only while the
project index lists it, so deleted and moved pages are left out. Each person
appears once per page, with their newest record. Left out too: the holder's
own records, people the page already names in `contributors`, suppressed
accounts and pages held by them, and contributors ItFtI hides from that page
(`hiddenContributors` in `src/rules/moderation.js`). Contributions are
one-sided: the page hasn't confirmed them.

## Environment variables

| Variable | Default | If it is missing |
| --- | --- | --- |
| `PUBLIC_BASE_URL` | `https://mcp.itfti.org` | The default is used. It must be an origin with no path. A bad value turns sign-in off (see below). Changing it makes everyone sign in again. |
| `PORT` | `3000` | The default is used. Railway sets it. |
| `DATA_DIR` | `/data` | The default is used. Mount the Railway volume here. If the folder cannot be written, the server still runs, logs `Could not save store`, and keeps everything in memory only. |
| `SESSION_ENCRYPTION_KEY` | none | A warning is logged. The server runs, and the public index is still saved, but the encrypted stores (sign-in sessions, MCP clients, pending confirmations) are not. After a restart everyone signs in again. The value is 32 random bytes in base64. |
| `ATPROTO_PRIVATE_KEY` | none | The server starts without sign-in: the index and the API work. There are no tools and no confirm page: `POST /mcp` answers every request with 401, since every MCP call needs sign-in. The value is a signing key (ES256, as a JWK) in base64. A key that cannot be read does the same and logs why. |
| `MCP_JWT_SECRET` | none | Same as a missing `ATPROTO_PRIVATE_KEY`. It must be at least 32 characters. |
| `EXTERNAL_MCP_RESOURCE_URL` | none | Sign-in for another MCP server (fti-discovery) is off. Set all three `EXTERNAL_MCP_` variables to turn it on. If one is missing or wrong, it stays off and the log says why. The value is that server's resource URL. It must match the other server's own setting exactly (for fti-discovery, `FTI_RESOURCE_URL`), including the `/mcp` path. |
| `EXTERNAL_MCP_SCOPE` | none | Same as a missing `EXTERNAL_MCP_RESOURCE_URL`. It must be the scope the other server checks. For fti-discovery that is `fti:discover`, fixed in its code. |
| `EXTERNAL_MCP_SIGNING_KEY` | none | Same as a missing `EXTERNAL_MCP_RESOURCE_URL`. An ES256 key as a JWK in base64, with a `kid`. It must not be the same key as `ATPROTO_PRIVATE_KEY`. |
| `JETSTREAM_URL` | `wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=org.itfti.profile` | The default is used. |
| `RELAY_URL` | `https://relay1.us-east.bsky.network` | The default is used. |
| `AXIOM_TOKEN` | none | No telemetry is collected. It must be a token that can only ingest into `AXIOM_DATASET`. |
| `AXIOM_DATASET` | none | Same as a missing `AXIOM_TOKEN`. |
| `AXIOM_URL` | `https://eu-central-1.aws.edge.axiom.co/v1/traces` | The default is used: Axiom's EU region. |
| `NODE_ENV` | none | Set it to `production`. The code does not read it. It only turns on Express's production mode. Error replies never include a stack trace either way. |

### Generate the secrets

Run each command once, in a bash or zsh shell, and copy the output into the host's variable settings. Do not save the output in a file in this repository. A secret you lose cannot be read back, only replaced.

`SESSION_ENCRYPTION_KEY`:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))"
```

`MCP_JWT_SECRET`:

```sh
node -e "console.log(require('node:crypto').randomBytes(48).toString('base64url'))"
```

`ATPROTO_PRIVATE_KEY`:

```sh
node -e "const c=require('node:crypto');const j=c.generateKeyPairSync('ec',{namedCurve:'P-256'}).privateKey.export({format:'jwk'});console.log(Buffer.from(JSON.stringify({...j,kid:'itfti-'+c.randomBytes(6).toString('hex'),alg:'ES256',use:'sig'})).toString('base64'))"
```

The server publishes only the public half of the key, at `/jwks.json`.

`EXTERNAL_MCP_SIGNING_KEY`: the same command as `ATPROTO_PRIVATE_KEY`, run again so the key is different. Its public half is published at `/.well-known/jwks.json`.

## Running it locally

```sh
npm install
npm test
DATA_DIR=./data PORT=3000 PUBLIC_BASE_URL=http://localhost:3000 node src/index.js
```

Node 22.12 or newer is needed. The tests use fictional accounts and make no network calls.

Without the three secrets the server runs the index, `GET /api/profiles`, `GET /api/profiles/:did`, `GET /api/projects`, `GET /api/funders/<host>`, `GET /api/funding` (and its downloads), `GET /api/supports`, `GET /api/contributions` and `GET /api/areas`. The MCP needs sign-in for every call, so without the secrets it answers 401. It still connects to the public Jetstream and relay to fill the index, unless you point `JETSTREAM_URL` and `RELAY_URL` somewhere else. Sign-in needs a public https address, so it cannot be tried on plain `localhost`.

## Deploying

The hosted service is `itfti-server` in the `production` environment of Railway project `ItFtI.org`. Its current configuration is:

- a 1 GB volume mounted at `/data`,
- `DATA_DIR=/data`, `PUBLIC_BASE_URL=https://mcp.itfti.org` and `NODE_ENV=production`,
- the three secrets from the table above, entered directly into Railway,
- a health check at `/health`, with a 60-second timeout configured on the service,
- the custom domain `mcp.itfti.org`, targeting port `8080`.

Cloudflare has a DNS-only CNAME from `mcp.itfti.org` to `nwgxy4n0.up.railway.app`, with Auto TTL. Railway also requires a TXT ownership record at `_railway-verify.mcp.itfti.org`. Use the verification value Railway supplies for the domain. Both records are needed before Railway can finish domain verification and issue its certificate.

Pushes to this repository's `main` trigger CI, and Railway deploys every push to `main`. (Auto-deploy was off on 2 December 2026 and has been on since at least 3 December; each deploy appears under the repository's GitHub deployments.) Keep the volume and existing secrets when deploying; generating new keys is not part of an ordinary deployment.

The Cloudflare record for `mcp.itfti.org` must be DNS-only (grey cloud), not proxied. The server counts requests per client address and trusts exactly one proxy in front of it (`trust proxy` is `1`: Railway's). If Cloudflare also sat in front, the address the server sees would be a Cloudflare address shared by many people, and the rate limits would apply to all of them together. If the record is ever proxied, change `trust proxy` in `src/index.js` first.

Limits per client address: `POST /mcp` allows 60 requests a minute without a valid token (each answered with 401) and 240 with one. Client registration allows 30 an hour, the authorize and consent steps 120 an hour, and browser sign-in 30 an hour.

## Index updates

The index follows profile, project, funding, guild supports and contribution changes from Jetstream and re-checks each at start-up and every six hours. A change to an account's `org.itfti.supports` records or its `org.itfti.group/self` record re-reads both (up to 300 supports); the supports re-check lists accounts by `org.itfti.supports`. A change to any of an account's `org.itfti.contribution` records re-reads all of them (up to 1000), and that re-check lists accounts by `org.itfti.contribution`. A project change re-reads all of that account's projects, so a create, edit or delete leaves the index matching the account. If `JETSTREAM_URL` is set without `wantedCollections=org.itfti.project`, the server adds it. The project re-check lists accounts by `org.itfti.project` and follows the same removal safeguards as profiles.

The re-check reads profiles from their own account servers, including profiles the relay no longer lists. A confirmed missing or invalid record is removed even if it is the last indexed profile. A transient read failure is not treated as an invalid record.

The Jetstream connection sends a WebSocket ping every 30 seconds after the previous matching pong and waits up to 10 seconds for a matching reply. A quiet connection that replies stays open. A missed reply or a connection that does not open within 10 seconds is logged, terminated and reconnected with backoff from the saved stream position.

For profiles omitted by the relay that cannot be read, the existing safeguard still refuses removal if the relay list is empty or the unchecked profiles make up more than half the remaining index. An incomplete relay listing never triggers removal based on omission.

## Hiding a profile

The server can hide a DID without touching the person's account. A hidden DID is not added to the index, not listed and not served by the API, and `profile_get` answers as if it had no profile. Its projects are hidden the same way, from `/api/projects`, `project_search` and `project_get`. If the profile was saved before it was hidden, that copy stays in `profiles.json` until the profile changes or a re-check removes it. Re-checks can remove nothing if the relay cannot be reached.

1. Add the DID to `suppressedDids` in `app/src/moderation.js` in [itfti-website](https://github.com/zhiganov/itfti-website). Do this only after the takedown request has been reviewed.
2. Here, run `node scripts/sync-rules.mjs <full commit sha of that change>`. It copies the rules byte for byte and records the commit in `src/rules/SOURCE.json`. Keep vendored files as exact upstream copies.
3. Run `npm test`, commit, and redeploy.

## What is stored, and where

Everything is in `DATA_DIR`. Changes are written about every 30 seconds and when the process is stopped. They are also written straight away when a token is issued or someone signs out with `profile_sign_out`. Files are private to the service user.

| File | Holds | Encrypted |
| --- | --- | --- |
| `profiles.json` | The public index: handle, display name, record and CID for each published profile. | No |
| `projects.json` | The public project index: handle, display name, and each project's key, record and CID, per account. | No |
| `funding.json` | Awarded funding records, with handle and display name, per account. | No |
| `supports.json` | Guild supports records with the guild's name and summary line, handle and display name, per account. | No |
| `jetstream.json` | Where to resume the Jetstream stream. | No |
| `atproto-sessions.enc` | The sign-in session for each person's Bluesky account, as the OAuth library keeps it. | Sign-in |
| `atproto-states.enc` | Sign-ins that have started and not finished. | Sign-in |
| `browser-sessions.enc` | Browser sign-ins for the confirm page. | Sign-in |
| `mcp-clients.enc` | Registered MCP clients, their account binding and a hash of their refresh token. | Sign-in |
| `mcp-pending-auths.enc`, `mcp-auth-codes.enc` | Authorization steps that have not finished. | Sign-in |
| `mcp-signed-out.enc` | When each account last signed out. | Sign-in |
| `pending-writes.enc` | Changes waiting for confirmation. | Sign-in |

When the `EXTERNAL_MCP_` variables are set, itfti-server also learns who signs in to that other server. `mcp-clients.enc` keeps the refresh-token hash for each client, with the DID and the server it was issued for. Signing in to it shares only the person's DID. It gives no permission to publish or change their profile, and no Bluesky session is kept for it.

Logs hold the MCP method, the tool name, the account's DID, MCP client ids, and status and error messages. These include why a token was rejected, each MCP method refused for having no token, the result of each confirmation, and errors from sign-in, storage and the index. A rejected token is not logged once its sender is over the rate limit. Logs never hold tokens, tool arguments, authorization links, callback parameters or confirmation ids.

With `AXIOM_TOKEN` and `AXIOM_DATASET` set, `src/telemetry.js` also sends one trace to Axiom for each signed-in MCP request. It holds the method, the tool name, the outcome, the timing, the kind of app (such as `claude-code`) and a code for the person that changes every day and at every restart. It never holds DIDs, client ids, IP addresses, tool arguments, results or error messages. Traces wait in memory for up to ten seconds, so a restart loses the last few. If Axiom can't be reached they are dropped, and one warning is logged. To send anything else, first get the privacy page wording in itfti-website approved.

## Rotating secrets

- `SESSION_ENCRYPTION_KEY`: the encrypted files can no longer be read. They are dropped at start-up with a warning. Everyone signs in again and open confirmation links stop working. The public index stays.
- `ATPROTO_PRIVATE_KEY`: stored Bluesky sessions name the old key, so they stop working. MCP tokens and browser sessions stay valid, so people are not asked to sign in again: the agent still looks connected, but confirming a change fails. To fix this, each person runs `profile_sign_out` and reconnects their agent, or opens `/auth/login`. The published public key changes at `/jwks.json`. Nothing in anyone's account changes.
- `MCP_JWT_SECRET`: every access token stops working at once. MCP clients that hold a refresh token get a new access token on their next refresh without the person signing in again.
- `EXTERNAL_MCP_SIGNING_KEY`: access tokens for the other server stop working at once, because the old key is no longer published. Clients that hold a refresh token get a new access token on their next refresh. To avoid that, publish the new key beside the old one first (the code doesn't do this yet).
- `PUBLIC_BASE_URL`: do not change it casually. It is the address in every sign-in and every token, so everyone signs in again.

## Licence

[GNU Affero General Public License v3.0](LICENSE). Every page this server shows links to the source code, as section 13 asks.
