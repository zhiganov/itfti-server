# Hosted profile MCP verification — 2 December 2026

The service is running at `https://mcp.itfti.org`, with its MCP endpoint at
`https://mcp.itfti.org/mcp`. Sign-in is enabled.

These checks exercised deployed `main` commit
`9b245015bdc9849a1d218e59e0e9c07b5b457e1c` through OpenCode 2.4.3 and direct
read-only HTTP requests. They describe this deployment, not later revisions or
all MCP clients.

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

## Remaining verification

- New-profile creation and unpublishing were not tested on the existing public
  profile. Removing that record is not part of this verification result.
- The authenticated 240-request limit and the registration and sign-in limits
  were not exhausted in live checks.
- Token expiry, automatic refresh and sign-out/revocation were not exercised
  in this live cycle.
- Codex and Claude Code were not install-tested in this cycle.
- The service advertises MCP `2025-03-26` while rejecting batches. That
  revision requires receiving batches.
  [Issue #7](https://github.com/zhiganov/itfti-server/issues/7) remains open;
  successful individual requests do not settle protocol conformance.
- First-week Railway usage and cost have not yet been recorded.

The existing fictional tests cover additional confirmation, conflict,
uncertain-write, expiry and revocation cases. Their coverage is separate from
the live results above.
