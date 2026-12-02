# MCP protocol migration assessment — 2 December 2026

## Recommendation

For [issue #7](https://github.com/zhiganov/itfti-server/issues/7), prefer a
focused migration to **2025-11-25** over adding batch execution. That final
revision removes batching and retains the initialization handshake this server
already implements.

The current revision is **2026-07-28**, not 2025-11-25. Supporting it would be
a larger, valid option, especially alongside a 2025-11-25 compatibility path.
Its additional wire-protocol changes are not needed just to resolve #7.

This assessment inspected `main` at
`9b245015bdc9849a1d218e59e0e9c07b5b457e1c`. Descriptions of the original
handler and its gaps below refer to that base. The
[live verification record](verification-2026-12-02.md) describes its
2025-03-26 deployment.

## Implementation status

The focused 2025-11-25 implementation was merged in
[PR #10](https://github.com/zhiganov/itfti-server/pull/10) as
`822469a66ce3365ae0553550d04f42e625935347` and verified in production.
It now:

- negotiates 2025-11-25 and requires that version's header after initialization;
- rejects invalid supplied Origins on the MCP endpoint, leaving the separate
  OAuth and confirmation routes unchanged;
- answers ping and rejects batches, malformed request IDs and notifications
  carrying IDs without dispatching them;
- returns OAuth-discoverable 401 responses for supplied invalid credentials,
  including notifications, while preserving anonymous public access;
- accepts case-insensitive Bearer schemes, without reading credentials from URLs.

All **184 local tests passed on Node 26.13.1**, including the existing
OAuth, refresh, account-binding, delayed-body sign-out, rate-limit and
human-confirmation regressions. The candidate changes no secrets, token
audiences, stored client registrations or confirmation-page behavior.

Production verification passed for that exact main SHA on `mcp.itfti.org`.
The existing OpenCode transport reconnected, read a public profile and
prepared an authenticated update with no content changes, without a fresh
sign-in or clearing OAuth credentials. Nothing was published or removed.
[Issue #7](https://github.com/zhiganov/itfti-server/issues/7) is closed.

## Options and practical differences

| Revision | Batches | Effect on this server |
| --- | --- | --- |
| `2025-03-26` | Receiving batches is required. | Keeping this claim requires implementing batch dispatch and deciding how every message consumes the request allowance. Current array rejection is incompatible with the claim. |
| `2025-06-18` | Batching was removed. | Keeps initialization and JSON-only HTTP responses. Adds the protocol-version header and the newer authorization model. It is a possible compatibility target, but adding another supported revision should serve an identified client. |
| `2025-11-25` | No batching. | Keeps the existing handshake and six-tool design. A focused migration can retain the tested OAuth and browser-confirmation flow while fixing the transport and bearer-error gaps below. |
| `2026-07-28` — current | No batching. | Replaces initialization with per-request metadata and mandatory `server/discover`. Requires new result/cache fields, HTTP header validation and modern error handling. Supporting both this and 2025-11-25 needs explicit version-specific behavior. |

A 2025-11-25 server would still need client reconnection to negotiate the
changed protocol. That is a transport reconnect, not inherently a new OAuth
login or MCP registration.

## Focused 2025-11-25 migration

### Required or material changes

1. **Advertise only revisions actually implemented.** Change initialization
   and documentation together. Do not advertise 2025-03-26 while continuing
   to reject batches.
2. **Handle `MCP-Protocol-Version`.** Clients must send it after initialization.
   Unsupported or invalid values must receive HTTP 400. Define the
   headerless-request behavior explicitly: the specification recommends
   assuming 2025-03-26 when no version can be identified. A server that
   does not implement that revision must not silently claim to serve it.
   Initialization itself must remain reachable for negotiation.
3. **Validate an incoming `Origin`.** Reject an invalid supplied origin with
   HTTP 403 on the MCP endpoint. Native requests without an Origin remain
   possible. This requirement already existed in 2025-03-26; it is an
   inherited gap, not a new cost caused by migration. Keep the existing
   OAuth callback and browser-form origin checks separate.
4. **Answer `ping` with an empty result.** The current switch returns
   “Method not found.” In the handshake-era ping specification, initiating
   pings is optional, but a receiver must answer one it receives.
5. **Distinguish no token from an invalid token.** Public tools can remain
   available without credentials. When a bearer token is supplied and
   fails validation, the newer authorization profile requires HTTP 401.
   Currently, `authContext` returns an anonymous context and public tools
   still succeed. Update that behavior and its explicit regression test,
   retaining protected-resource discovery in the 401 response.

The server can retain single JSON responses, its 64 KB body limit, the
existing per-IP budgets, and properly formed GET/DELETE requests returning
405. It does not need to add SSE, protocol session IDs, tasks, sampling,
elicitation or structured tool output to make this migration.

### OAuth compatibility: preserve what works

The current implementation already:

- publishes protected-resource and authorization-server metadata;
- provides dynamic client registration and PKCE;
- signs its own MCP tokens and checks their issuer, audience, client
  registration, account binding and sign-out state;
- restores the separate ATProto session only when it is needed.

Tokens use the public origin as their audience. The specification allows
an origin or a more specific endpoint as the canonical server URI.
Protected-resource metadata currently identifies `/mcp`; both identifiers
refer to this one server.

The client must send the OAuth `resource` parameter even when its
authorization server does not support Resource Indicators. The current
authorization and token handlers ignore that parameter. This does not,
by itself, require replacing the OAuth implementation: retain strict
same-server audience validation and document the canonical resource
identity. If Resource Indicator support is added, reject unrelated targets
and test any supported same-server aliases.

Do not rotate secrets, change `PUBLIC_BASE_URL`, discard client
registrations, or change token audiences just to bump the protocol.
Existing access tokens and refresh records need regression coverage.
A mandatory fresh sign-in has not been established.

The person still confirms every publish or removal in the browser. A
different protocol revision does not replace that product boundary with
agent approval.

## What 2026-07-28 would additionally require

- Mandatory `server/discover`, supported-version errors, and protocol
  version/client capabilities in request `_meta` instead of initialization.
- Required `MCP-Protocol-Version`, `Mcp-Method`, and applicable `Mcp-Name`
  headers. Validate them against the body, including the specified Base64
  encoding. Missing or mismatched headers produce HTTP 400 and
  `HeaderMismatch` (`-32020`).
- Required `resultType` on results, and `ttlMs`/`cacheScope` on cacheable
  results such as discovery and list methods. Keep account results and
  confirmation URLs out of shared caches.
- Modern unknown-method HTTP 404 responses and
  `UnsupportedProtocolVersionError` (`-32022`) for unsupported versions.
- Review the current custom rate-limit code `-32029`: this revision
  reserves `-32020` through `-32099` for protocol errors. Do not copy that
  application error unchanged into a new modern implementation without
  resolving its allocation.
- Keep legacy initialization, ping and legacy result behavior only in a
  deliberately supported older-version path. Modern MCP removes ping.
- Keep application OAuth sessions and pending confirmations. Removal of
  *protocol-level* sessions does not remove either kind of application state.

Dynamic client registration is deprecated in 2026-07-28 but remains a
fallback for authorization servers without Client ID Metadata Documents.
This is not a reason to interrupt the existing working sign-in flow.
MRTR, subscriptions and other optional capabilities need not be added to
these six tools. Returning a completed tool result containing a browser
confirmation link can preserve the current human-confirmation design.

## Client evidence and verification path

- **OpenCode 2.4.3:** the existing connection worked against the original
  2025-03-26 deployment and, after transport reconnection, the migrated
  2025-11-25 deployment. Public reading and authenticated preparation passed
  without a new sign-in. OpenCode V2 documentation describes modern probing
  and a legacy path through 2025-11-25.
- **Codex:** installed CLI version is 0.172.0. Its negotiated protocol
  revision was not checked. No MCP entry was added or changed.
- **Claude Code:** not run on its intended host in this assessment.
  Compatibility is not claimed from the other clients' results.

For the focused migration, use the existing HTTP fixtures in
`tests/mcp-read.test.js` for initialization, version headers, invalid Origin,
ping, invalid bearer responses, notification responses and batch rejection.
Keep the existing auth and confirmation regressions. No new test runner
or account is needed for these local checks.

Post-deployment discovery, a public read and an authenticated
no-content-change preparation passed after reconnecting the existing
OpenCode transport without clearing its OAuth credentials. Browser
publication was not repeated: this migration did not change the relevant
authentication or confirmation behavior. Other native clients remain
separately unverified until exercised.

## Sources

- [Current revision and versioning](https://modelcontextprotocol.io/specification/versioning)
- [2025-03-26 base protocol: batches are required](https://modelcontextprotocol.io/specification/2025-03-26/basic)
- [2025-03-26 transport: Origin validation already required](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports)
- [2025-06-18 changes: batching removed](https://modelcontextprotocol.io/specification/2025-06-18/changelog)
- [2025-11-25 changes](https://modelcontextprotocol.io/specification/2025-11-25/changelog)
- [2025-11-25 HTTP transport](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports)
- [2025-11-25 authorization and canonical resource URIs](https://modelcontextprotocol.io/specification/2025-11-25/basic/authorization)
- [2025-11-25 ping](https://modelcontextprotocol.io/specification/2025-11-25/basic/utilities/ping)
- [2026-07-28 changes](https://modelcontextprotocol.io/specification/2026-07-28/changelog)
- [2026-07-28 versioning and backward compatibility](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning)
- [2026-07-28 discovery](https://modelcontextprotocol.io/specification/2026-07-28/server/discover)
- [2026-07-28 HTTP transport](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http)
- [OpenCode MCP protocol selection](https://opencode.ai/docs/mcp-servers#protocol-version)
- Current implementation: [`src/mcp/handler.js`](../src/mcp/handler.js),
  [`src/auth/mcpOauth.js`](../src/auth/mcpOauth.js), and
  [`tests/mcp-read.test.js`](../tests/mcp-read.test.js).
