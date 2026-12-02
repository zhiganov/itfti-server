# Index correctness and connection liveness — 2 December 2026

This review covers fixes for [#4](https://github.com/zhiganov/itfti-server/issues/4),
[#5](https://github.com/zhiganov/itfti-server/issues/5) and
[#6](https://github.com/zhiganov/itfti-server/issues/6), based on
`b67928a9e66e8007216e9b20dfbc9074d556c3be`. The checks below are local
verification, not evidence of a production deployment.

## Changes

- **Invalid records:** `InvalidProfileError` distinguishes a confirmed
  invalid profile from a failed read. It requires a successful reply for
  the canonical record URI, a valid CID and rejection by the shared record
  validator. Network, identity, HTTP, JSON, URI and CID failures remain
  ordinary read errors. Live updates and backfill remove the invalid
  cached record only if its index version has not changed during the read.
- **Missing profiles:** after a complete relay listing, backfill re-reads
  omitted profiles from their account servers, at most five at a time.
  Confirmed missing or invalid records are removed even when the relay
  list is empty or only one profile remains. Profiles that still exist are
  refreshed. Only profiles whose source reads fail remain eligible for the
  existing relay-based removal fallback: an empty relay list or an
  unchecked set larger than half the remaining index prevents removal.
  Incomplete listings never trigger removal based on omission.
- **Connection liveness:** the pinned `ws@8.23.1` client uses a 10-second
  connection deadline, a 30-second ping interval and a 10-second deadline
  for the matching pong. A quiet connection that replies stays open.
  A stalled connection is logged, terminated and reconnected with the
  existing backoff and saved `time_us` cursor. Compression is disabled.
  Timers are unref'ed and cleared on disconnect or stop; events from an
  old socket cannot affect its replacement.

Version guards also protect backfill against concurrent updates and
deletions, including changes before a queued source read starts and after
a failed read while other confirmations are pending. Vendored rules and
lexicons are unchanged.

## Verification

All tests used fictional accounts. Local checks ran on Node `v26.13.1`.

| Check | Result |
| --- | --- |
| `node --test --test-reporter=spec tests/identity.test.js tests/backfill.test.js tests/jetstream.test.js` | 73 passed; none failed, skipped or canceled. |
| `npm test -- --test-reporter=spec` | 220 passed; none failed, skipped or canceled. |
| `npm ls ws --depth=0` | Exact direct dependency `ws@8.23.1`. |
| `git diff --check` | Passed. |
| `git diff --exit-code HEAD -- src/rules src/lexicons` | Passed. |

A disposable loopback check with the installed `ws` client verified
automatic pong replies, matching pongs on a quiet connection, message
handling, termination after a missed pong and reconnect with the saved
cursor. Its client and listening server were closed afterward.

The stream/identity implementation and backfill implementation received
cross-review. No material unresolved findings remained.

## Limits

No public Jetstream, PDS or OAuth calls were made for this repair. No
existing profile or account connection was changed. Local regression and
loopback evidence do not establish production liveness. The
[hosted verification record](../verification-2026-12-02.md) describes the
earlier deployed revision, not these fixes.
