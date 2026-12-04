# Brief: publish projects from an agent (hosted MCP)

**For:** an agent working in this repository. **Design:**
[Project pages](https://github.com/zhiganov/impact-to-funding/blob/main/docs/project-pages-design.md)
in ItF. The app already publishes projects (itfti-website `app/`, slice 4,
PR #77). This brief lets a connected agent ask to publish one, with the person
approving in the browser.

## Why

Decided by Artem on 2026-12-04, after playtesting the ItF plugin: an agent
that writes a project draft should be able to send it for publishing, as it
can for profiles, instead of only handing over a file. Nothing is published
from chat alone.

## Approval

Every project write is confirmed in the browser on mcp.itfti.org, like first
profile publication and removal today. No in-chat approval or publishing grant
for projects in this version. The tools only prepare and return a
`confirmUrl`; they never write.

## Work

1. **Shared rules.** Vendor from itfti-website at its latest `main`, the way
   `src/rules/` already vendors profile files, and record each in
   `src/rules/SOURCE.json`:
   - `app/lexicons/` (`org.itfti.project`, `org.itfti.theoryOfChange`,
     `org.itfti.defs`, `com.atproto.repo.strongRef`) into `src/lexicons/`;
   - `app/src/projects.js`, `app/src/project-draft.js` and
     `app/src/toc-mermaid.mjs` into `src/rules/`.
   Keep local changes to a minimum and list them in `SOURCE.json`.
2. **Sign-in permission.** The server's ATProto sign-in asks for
   `repo:org.itfti.profile` only (`SCOPE` in the vendored `config.js`). Add
   `repo:org.itfti.project` and `repo:org.itfti.theoryOfChange`, matching the
   app. Existing stored sessions keep the old scope: before a project write,
   check the session's granted scope and, if it falls short, have the
   confirmation page ask the person to sign in again. Profile tools keep
   working meanwhile. Update the sign-in page's wording to say what is asked.
3. **Tools** (all need the signed-in connection, all return without writing):
   - `project_list`: the person's own projects (key, URI, CID, name, status)
     and, per project, its stated theory-of-change versions (key, title,
     `createdAt`). Read straight from their PDS.
   - `project_publish`: takes an `itf.project-draft/0.1-local` object.
     Validate it with the vendored draft rules. A `projectUri` must be in the
     person's own repo; load that project and its CID. Returns the account
     handle, a field-level diff for an edited project (or the full fields for a
     new one), the theory-of-change text list (`tocToText`) if supplied, and a
     `confirmUrl`. The agent must show this to the person before they open the
     link.
   - `project_unpublish`: takes a project key, its expected CID and
     `includeTheories` (boolean). Returns what will be deleted and a
     `confirmUrl`.
   - `theory_unpublish`: takes a theory key and expected CID. Returns a
     `confirmUrl`.
   Use the existing pending store (`src/confirm/pending.js`: single use,
   10-minute expiry, encrypted, bound to the DID and client). Mark the tools'
   descriptions so an agent knows it must show the preview and that the
   person approves in the browser.
4. **Confirmation page** (`src/confirm/`). For each action, show the account,
   then exactly what will be written or deleted:
   - project fields (or the diff), the theory of change as the text list, its
     uncertainty and the note that support labels are judgements with reasons,
     not measurements. No diagram on this page; say the diagram appears on the
     project page after publishing, and link to it once published;
   - an approve button and a cancel link.
   On approve, write with the same rules as the app:
   - new project: `createRecord` with a TID key and `createdAt`; edit:
     `putRecord` with `swapRecord` and `updatedAt`. An edit keeps fields the
     draft cannot carry (`contributors`, `readings`, `movedTo`, `createdAt`)
     exactly as they were;
   - theory of change: always a new record, `project` set to the project's URI
     and current CID; never edited in place;
   - project first, then theory. If the theory write fails after the project
     succeeded, say so and offer to retry the theory alone;
   - `InvalidSwap`: show "changed elsewhere" and ask the agent to prepare
     again; never overwrite;
   - removal deletes with `swapRecord`; with `includeTheories`, also the
     person's stated theories whose `project.uri` matches. Readings in other
     people's accounts are untouched; say so.
   After success, show the public link
   `https://app.itfti.org/project/<did>/<key>`.
5. **Docs.** README: the four tools, the approval rule, the wider sign-in
   permission. Keep `profile_*` behaviour unchanged.

## Check

- `npm test` passes, with tests for: each tool refusing without sign-in; a
  draft refused by the rules (wrong format, bad node reference, `projectUri`
  in another repo); new project and edit (diff, swap, preserved
  `contributors`/`readings`); theory written after the project with its URI
  and CID; theory failure then retry; `InvalidSwap`; old scope asks to sign in
  again and writes nothing; removal with and without theories; pending ids
  single use, expired, and bound to DID and client; the confirmation page
  escaping record text.
- Run locally against a mocked PDS and paste a `project_publish` response and
  a screenshot of the confirmation page in the PR.

## Rules

- New branch from the latest `main`, open a PR, don't merge. `main`
  deploys to production on every push.
- Fictional data and mocked servers only. Write nothing to a real account.
- Plain, short sentences in UI and tool text. No em dashes.

## Out of scope

The read-only index and `project_get`/`project_search` (slice 6), in-chat
approval for project edits, readings, contributor confirmation, moving. After
this merges, Claude updates the ItF project draft guide to use these tools when
the hosted MCP is connected, and the app's privacy page.
