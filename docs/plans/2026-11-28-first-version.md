# itfti-server first version: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run `mcp.itfti.org` on Railway with a public index of `org.itfti.profile` records and an MCP that lets a signed-in person read, prepare, publish and unpublish their own profile after confirming each write in the browser.

**Architecture:** One Node service (Express, ES modules, plain JavaScript). An indexer fills an in-memory map from Jetstream and a relay backfill and saves it to the Railway volume. The MCP sign-in chain (MCP OAuth in front of ATProto OAuth) is ported from Avails with its documented fixes built in. Writes go to the person's PDS only from the confirmation page, never from a tool call.

**Tech Stack:** Node 22.12+, Express 4, `@atproto/oauth-client-node`, `@atproto/lexicon`, `node:test`, Node's built-in `WebSocket` and `node:crypto`. Railway (service + volume), Cloudflare DNS.

**Spec:** [impact-to-funding #168, plan comment of 2026-11-28](https://github.com/zhiganov/impact-to-funding/issues/168#issuecomment-7237987326), plus the tool list, confirmation and validation rules in `impact-to-funding/docs/profile-mcp-assessment.md`.

## Global Constraints

- Licence AGPL-3.0; `package.json` `"license": "AGPL-3.0-only"`.
- Node `>=22.12`, `"type": "module"`, no TypeScript, no build step.
- ATProto scope exactly `atproto repo:org.itfti.profile`. Collection `org.itfti.profile`, record key `self`.
- Record rules come from itfti-website's `app/src/profile.js`, `app/src/config.js`, `app/src/draft.js` and `app/lexicons/org.itfti.profile.json`, vendored byte-for-byte (Task 1). No hand-written field rules.
- Tokens, signing keys, authorization URLs and callback parameters never appear in tool results or logs.
- A tool call alone never writes to a PDS. Any `approved`-style argument from the client is ignored.
- Sessions are encrypted at rest with AES-256-GCM; the key comes from `SESSION_ENCRYPTION_KEY` (32 bytes, base64).
- Tests use fictional DIDs and records only. Live checks use a separate test account, never a real person's profile.

## Review Focus

- **Jetstream drops or restarts:** the indexer resumes from the saved cursor and the next backfill catches anything missed. Pinned in Task 3.
- **A profile is deleted or hidden after indexing:** it disappears from the API and `profile_search` at once. A DID in `suppressedDids` is never served. Task 3.
- **Uncertain write (timeout after `putRecord`):** no retry. The page says to reload, and the next attempt re-reads and re-diffs. Task 6.
- **Confirmation link reused, expired or opened by a different signed-in account:** refused with a plain message, no write. Task 6.
- **Encryption key missing or changed:** the server starts, logs that stored sessions were dropped, and asks people to sign in again. It never crashes or serves plain-text sessions. Task 2.

## File structure

```
src/index.js                 app wiring, routes, startup
src/config.js                env, public base URL, constants
src/rules/                   vendored profile rules (Task 1) + SOURCE.json
src/store.js                 encrypted volume persistence (Task 2)
src/atproto/identity.js      DID → PDS, handle checks, getRecord
src/index/                   profileIndex.js, jetstream.js, backfill.js, routes.js (Task 3)
src/auth/                    atprotoClient.js, mcpOauth.js, jwt.js, clients.js, issuers.js (Task 4)
src/mcp/                     handler.js, tools.js (Tasks 5–6)
src/confirm/                 pending.js, routes.js, page.js (Task 6)
tests/                       one *.test.js per module
scripts/sync-rules.mjs       refresh vendored rules from a pinned itfti-website commit
```

---

### Task 0: Scaffold

**Files:** `package.json`, `src/index.js`, `src/config.js`, `tests/health.test.js`, `railway.json`, `.gitignore`

**Produces:** `createApp(): express.Application` exported from `src/index.js`; `GET /health` → `200 {"ok":true}`.

- [ ] Test: `GET /health returns ok` with `createApp()` on an ephemeral port.
- [ ] Implement; `npm test` runs `node --test tests/`.
- [ ] `railway.json`: start command `node src/index.js`, health check path `/health`.
- [ ] Commit.

### Task 1: Vendored profile rules

**Files:** `scripts/sync-rules.mjs`, `src/rules/{profile.js,config.js,draft.js,org.itfti.profile.json,SOURCE.json}`, `tests/rules.test.js`

**Produces:** `validateRecord(record)`, `makeRecord(fields, previous, now)`, `recordsEqual(a, b)`, `parseProfileDraft(text)`, `applyProfileDraft(fields, changes)`, `COLLECTION`, `RECORD_KEY`, `SCOPE`, plus `fieldsFrom(record)` in `src/rules/fields.js` (the one local helper; it mirrors `fieldsFrom` in the app's `main.js`).

- [ ] `sync-rules.mjs <commit>` fetches the four files from `raw.githubusercontent.com/zhiganov/itfti-website/<commit>/app/...`, rewrites only the lexicon import path, and writes `SOURCE.json` with the commit and each file's SHA-256.
- [ ] Test: every vendored file's SHA-256 matches `SOURCE.json`, and `makeRecord` on the app's fictional draft example produces a record that `validateRecord` accepts.
- [ ] Test: `fieldsFrom(makeRecord(fields))` round-trips `summary`, `areas`, `supportProfile`, `badge` and `reports`.
- [ ] Commit.

### Task 2: Encrypted store

**Files:** `src/store.js`, `tests/store.test.js`

**Produces:** `createStore({ dir, key })` → `{ register(name, map, { encrypted }), markDirty(name), saveNow(), load() }`. Saves every 30 s and on `SIGTERM`; writes go to a temp file and are renamed into place.

- [ ] Tests: a round trip restores the maps; encrypted files contain no plain DIDs or tokens; a wrong key yields empty session maps plus one warning log; a missing key refuses to register encrypted stores and logs it.
- [ ] Implement with AES-256-GCM, a fresh 12-byte IV per save, and the auth tag stored beside the ciphertext.
- [ ] Commit.

### Task 3: Profile index and public API

**Files:** `src/atproto/identity.js`, `src/index/{profileIndex.js,jetstream.js,backfill.js,routes.js}`, `src/index/suppressed.js`, tests for each

**Produces:**
- `readProfile(did) → { did, handle, record, cid, source } | null`, which resolves the PDS like the app's `api.js` and validates with `validateRecord`.
- `profileIndex.upsert(entry)`, `.remove(did)`, `.get(did)`, `.search({ q, limit, cursor }) → { profiles, cursor }`. Search matches `q` case-insensitively against handle, summary and areas. `limit` defaults to 20, maximum 100.
- `GET /api/profiles?q=&limit=&cursor=` and `GET /api/profiles/:did`, CORS-open for GET.

- [ ] Jetstream: connect to `wss://jetstream2.us-east.bsky.network/subscribe?wantedCollections=org.itfti.profile&cursor=<saved time_us>`. On `create`/`update` call `readProfile` and upsert (never trust event bodies alone). On `delete`, remove. Reconnect with backoff (1 s doubling to 60 s). Save the cursor with the index.
- [ ] Backfill on start and every 6 hours: page `com.atproto.sync.listReposByCollection` on `https://relay1.us-east.bsky.network`, `readProfile` each DID, upsert found records and remove DIDs whose record is gone.
- [ ] `suppressed.js` exports `suppressedDids`. Sync it from the app's `app/src/moderation.js` with Task 1's script. Suppressed DIDs are never upserted or served.
- [ ] Tests: a fake Jetstream stream (create, update, delete, disconnect, resume from cursor); backfill removes a vanished record; search ranks nothing it shouldn't serve; a suppressed DID returns 404; `limit=1000` is clamped to 100.
- [ ] Commit.

### Task 4: Sign-in chain (ported from Avails)

**Files:** `src/auth/*`, `tests/auth.test.js`

Port from `Citizen-Infra/avails` `server/src/routes/auth.js` and `server/src/mcp/{oauth.js,jwt.js,clients.js,issuers.js}`. Keep their routes: `/.well-known/oauth-protected-resource`, `/.well-known/oauth-authorization-server`, `/mcp/register`, `/mcp/authorize`, `/mcp/token`, `/auth/callback`, `/client-metadata.json`, `/jwks.json`.

**Produces:** `getAtprotoClient()`, `restoreSession(did) → OAuthSession | null`, `verifyMcpToken(token) → { did, clientId } | null`.

- [ ] Request scope `atproto repo:org.itfti.profile`; confidential client with `private_key_jwt`; keys from `ATPROTO_PRIVATE_KEY` (one per domain, avails#150).
- [ ] Restore sessions on the request path only, never at startup (avails#117).
- [ ] `verifyToken` checks issuer and audience against `https://mcp.itfti.org` (avails#156).
- [ ] Log which case failed when a token is valid but its client registration or DID binding is missing.
- [ ] Session, client and state maps go through Task 2's encrypted store.
- [ ] Tests: registration and the code-for-token exchange with PKCE; wrong `iss`/`aud` rejected; startup makes no network calls; lost registration logs the specific reason.
- [ ] Commit.

### Task 5: MCP endpoint and read tools

**Files:** `src/mcp/handler.js`, `src/mcp/tools.js`, `tests/mcp-read.test.js`

**Consumes:** `verifyMcpToken`, `readProfile`, `profileIndex.search`.

**Produces:** `POST /mcp` (JSON-RPC, protocol `2025-03-26`, ported from Avails' `handler.js`). Tools:
- `profile_get({ actor })`: handle or DID → `{ did, handle, record, cid, source }`. No sign-in needed.
- `profile_search({ q, limit })`: reads the index. No sign-in needed.

- [ ] Tests: `tools/list` shows six tools, with `profile_publish` and `profile_unpublish` annotated as not read-only; both read tools work unauthenticated; an unknown handle returns a plain error, not a stack trace.
- [ ] Commit.

### Task 6: Prepare, confirm, publish and unpublish

**Files:** `src/confirm/{pending.js,routes.js,page.js}`, additions to `src/mcp/tools.js`, `tests/confirm.test.js`

**Produces:**
- `profile_prepare_update({ changes })` (signed in): `changes` uses the `itf.profile-draft/0.1-local` `changes` shape. It reads the current record, applies `applyProfileDraft` → `makeRecord` and returns `{ candidate, diff, expectedCid }`. No write.
- `profile_publish({ candidate, expectedCid })` and `profile_unpublish({ expectedCid })`: create a pending action and return `{ confirmUrl, expiresAt }`.
- `profile_sign_out()`: revokes and deletes the person's session.
- `pending.create({ did, action, candidate, expectedCid }) → id` (32 random bytes, base64url, single use, expires after 10 minutes).
- `GET /confirm/:id` shows the account, PDS, current CID, the full candidate and a field-level diff. `POST /confirm/:id` re-checks, writes with `swapRecord: expectedCid` (`null` for a new record) and reads back.

- [ ] The confirm page needs the same account signed in through the browser (the `/auth` flow). It shows plain text built with escaping, and form-action is limited to self.
- [ ] Tests: reuse, expiry and a different account are refused with no write; a CID mismatch asks for a fresh prepare; a timeout after the write reports "check before retrying" and doesn't retry; an `approved: true` argument has no effect; read-back confirms the record or its absence.
- [ ] Commit.

### Task 7: Deploy and verify

- [ ] Railway: new service from this repo, a volume mounted at `/data`, and variables `PUBLIC_BASE_URL=https://mcp.itfti.org`, `SESSION_ENCRYPTION_KEY`, `ATPROTO_PRIVATE_KEY`, `MCP_JWT_SECRET`.
- [ ] Cloudflare: show the exact `mcp.itfti.org` record to Artem before creating it. Then attach the domain in Railway.
- [ ] Check: `/health`, `/api/profiles` lists the published profiles, and `claude mcp add --transport http itfti https://mcp.itfti.org/mcp -s user` signs in a **test account**, which prepares, confirms, publishes, edits and unpublishes. A signed-out view of app.itfti.org shows each state.
- [ ] Record the service ID and URL in `claude-config/docs/deployments.md`.
- [ ] After one week, read the real cost from Railway's usage API and add it to #168.

### Task 8: Docs before announcing

- [x] itfti-website PR: the app README and privacy page say a server now exists, what it stores (index, encrypted sign-in sessions) and how to sign out or ask for removal; `app/OPERATIONS.md` covers `mcp.itfti.org`.
- [x] Update impact-to-funding #168 (the repo and operator are confirmed) and `docs/profile-mcp-assessment.md`.
- [x] impact-to-funding docs: how to add the hosted MCP in Claude Code, OpenCode and Codex.

Done on 2 December 2026: itfti-website #63 (README, privacy page, `OPERATIONS.md`) and impact-to-funding #172 (`docs/hosted-profile-mcp.md`, assessment marked as replaced). #168 records the hosted decision and delivery.
