# Hosted profile MCP verification — 2 December 2026

The service is running at `https://mcp.itfti.org`, with its MCP endpoint at
`https://mcp.itfti.org/mcp`. Sign-in is enabled.

The initial checks exercised deployed `main` commit
`9b245015bdc9849a1d218e59e0e9c07b5b457e1c` through OpenCode 2.4.3 and direct
read-only HTTP requests. They describe this deployment, not later revisions or
all MCP clients. The later protocol-migration checks are recorded separately
below.

## Results

| Check | Observed result |
| --- | --- |
| Domain and TLS | The DNS-only CNAME and ownership TXT were present on the authoritative nameservers and public resolvers. Railway reported domain ownership verified and a valid certificate. HTTPS passed certificate verification. |
| Public access | `/health` and `/api/profiles` returned 200. MCP initialization, tool discovery, `profile_get` and `profile_search` worked. |
| Sign-in configuration | Six tools were exposed. OAuth metadata requested `atproto repo:org.itfti.profile`; the JWKS endpoint returned a public ES256 key without private key material. |
| Unauthenticated account tool | `profile_prepare_update` returned 401 with the protected-resource discovery challenge. |
| Preparation and confirmation | Two prepared updates preserved the existing summary, areas and creation date. Each added or changed only `updatedAt`. A person confirmed each in the browser, and public PDS readback and index search returned the saved result. |
| Restart persistence | A pending confirmation was created before restarting the same Railway deployment without rebuilding. Authenticated MCP preparation worked after the new process started. The person opened the saved confirmation without signing in again and completed its write. This exercised persisted MCP client state, pending actions, browser sessions and restoration of the account's OAuth session. |
| Wrong-account refusal | Opening another pending confirmation while signed in as a different account showed “Different account” and “Nothing was changed.” Public readback retained the previous record's CID. No publication was confirmed in this check. |
| Anonymous rate limit | 60 small unauthenticated initialization requests succeeded; the 61st returned HTTP 429, JSON-RPC error `-32029` and `Retry-After`. Authenticated MCP search still worked afterward. |

The existing public profile was preserved throughout the checks. Only its
update timestamp changed. No app password was used.

## Storage evidence

The service has a volume mounted at `/data` and a configured
`SESSION_ENCRYPTION_KEY`. The implementation saves session and pending-action
stores with AES-256-GCM; the live restart check exercised their restoration.
The volume's file contents were not inspected directly.

## Protocol migration verification

[PR #10](https://github.com/zhiganov/itfti-server/pull/10) migrated the service
to MCP `2025-11-25`, resolving
[issue #7](https://github.com/zhiganov/itfti-server/issues/7).
Both PR and main CI passed on Node 22.12.0; the reviewed candidate had also
passed all 184 local tests on Node 26.13.1.

Railway auto-deploy was verified disabled. The rollout explicitly selected
merged `main` commit `822469a66ce3365ae0553550d04f42e625935347`, rather than
redeploying the previous commit. The deployment evidence guard verified it as
the sole active deployment, `d1bc89fa-1a66-41da-b421-69332bff15db`, with a
running replica and `mcp.itfti.org` assigned in the existing production
service. No secrets, storage settings or auto-deploy settings were changed.

All 15 direct HTTPS checks passed:

- health, the public index and six-tool discovery;
- headerless initialization negotiating `2025-11-25` and ping with the
  configured Origin;
- HTTP 400 for missing or old protocol versions and for batches;
- HTTP 403 for an invalid Origin;
- HTTP 401 for an invalid supplied bearer and for an account tool without
  credentials;
- notification HTTP 202 and GET/DELETE HTTP 405;
- a public profile read retaining the existing CID.

The existing OpenCode 2.4.3 transport was disconnected and reconnected
without clearing OAuth credentials or adding a server. A public read and an
authenticated preparation then succeeded. Reusing the existing summary
produced an empty content diff and the existing expected CID; no publication
or removal was requested, and no fresh sign-in was needed. An empty draft was
also correctly rejected as containing no changes.

## Remaining verification

- New-profile creation and unpublishing were not tested on the existing public
  profile. Removing that record is not part of this verification result.
- The authenticated 240-request limit and the registration and sign-in limits
  were not exhausted in live checks.
- Token expiry, automatic refresh and sign-out/revocation were not exercised
  in this live cycle.
- Codex and Claude Code were not install-tested in this cycle.
- First-week Railway usage and cost have not yet been recorded.

The existing fictional tests cover additional confirmation, conflict,
uncertain-write, expiry and revocation cases. Their coverage is separate from
the live results above.
