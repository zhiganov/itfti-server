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

The 4 December live check below covers new-profile creation, unpublishing,
sign-out and the first Claude Code install test.

- New-profile creation and unpublishing were not tested on the existing public
  profile. Removing that record is not part of this verification result.
- The authenticated 240-request limit and the registration and sign-in limits
  were not exhausted in live checks.
- Token expiry, automatic refresh and sign-out/revocation were not exercised
  in this live cycle.
- Codex and Claude Code were not install-tested in this cycle.
- First-week Railway usage and cost are recorded below, under 14 December.

The existing fictional tests cover additional confirmation, conflict,
uncertain-write, expiry and revocation cases. Their coverage is separate from
the live results above.

## Live check with a fresh account, 4 December 2026 (#17)

Deployed `main` commit `7211259a08ad7dabbf0e2cbdcdf6a0c2481854ab`, client
Claude Code 2.1.336. The account was `citizen-infra.org`
(`did:plc:qewns4bnmsvy37msrd4ec32y`), which had no ItFtI profile before the
check. Times are UTC.

| Step | Observed result |
| --- | --- |
| Connect | `claude mcp add --transport http --scope local itfti-cibc https://mcp.itfti.org/mcp`, then sign-in from `/mcp` as `citizen-infra.org` (14:51). Tools were listed and authenticated calls worked. |
| Create | `profile_prepare_update` from nothing returned `expectedCid: null` and a four-field diff. Its `profile.handle` showed the DID instead of `citizen-infra.org`. `profile_publish` returned a confirmation link. The browser was signed in as a different account, so the link first returned 403; it then sent the person to sign in, and after signing in as `citizen-infra.org` the person approved it (14:54). The PDS record and `profile_search` both returned the new profile. |
| Edit | Adding one area returned an `updateId`, because this connection had chat publishing. The person approved it in chat and `profile_publish_update` wrote it (14:55). The PDS record had the new CID and `updatedAt`, and an area search found it. |
| Unpublish | `profile_unpublish` with the current CID returned a confirmation link. After the person approved it (14:56), `profile_get` reported no profile, the PDS returned `RecordNotFound`, and `profile_search` no longer listed the account. |
| Sign out | `profile_sign_out` returned `signedOut: true` and `remoteRevoked: true` (14:57). The next tool call with the old token got HTTP 401, and Claude Code asked to sign in again. |

Still unverified after this check:

- **The grant at the account provider did not disappear.** About five minutes
  after sign-out, Bluesky's connected-apps page
  (`https://bsky.social/account/u/citizen-infra.org/apps`) still listed
  "ItFtI impact profiles" (`https://mcp.itfti.org/client-metadata.json`) three
  times: two authorised on 4 December (last accessed about 7 and 10 minutes
  earlier) and one on 2 December. The 4 December pair matches this check's MCP
  sign-in and its browser sign-in. The 2 December one predates this check. So
  either `remoteRevoked: true` didn't revoke the grant at the provider, or the
  page keeps revoked grants listed. Which of the two is unknown.
- No token refresh happened during the 6-minute session.
- `profile_prepare_update` showed the DID as the handle for a profile that
  didn't exist yet. `profile_get` resolved the handle once the profile existed.

## Railway usage and cost, week to 14 December 2026

Railway's usage API, queried for the `itfti-server` service on 14 December at
about 07:30 UTC. Prices use Railway's published rates: $10 per GB-month of
memory, $20 per vCPU-month, $0.05 per GB of egress and $0.15 per GB-month of
volume.

| Window | Cost | Average memory | Average CPU | Egress | Volume |
| --- | --- | --- | --- | --- | --- |
| 7 days | $0.30 | 114 MB | 0.003 vCPU | 0.40 GB | 0.05 GB |
| Last 24 hours | $0.04 | 97 MB | 0.003 vCPU | 0.06 GB | 0.04 GB |

At this rate the service costs about $1.30 a month. Memory is almost all of
it. Average memory in the last 24 hours was lower than across the week, so
there is no sign of a leak.
