# Brief: publish a new signing key beside the old one

**For:** an agent working in this repository.

## Why

`EXTERNAL_MCP_SIGNING_KEY` signs the access tokens that fti-discovery accepts
(ttS#24). Today, changing it breaks every live token at once, because only the
current key is published at `/.well-known/jwks.json` (README, "Rotating
secrets"). fti-discovery goes live at `https://fti.itfti.org/mcp`; this must
work before the key is ever rotated.

## Work

1. **Previous keys.** A new optional variable,
   `EXTERNAL_MCP_PREVIOUS_PUBLIC_KEYS`: base64 of a JSON array of up to 3
   **public** ES256 JWKs, each with a `kid`. Refuse to start if any holds a
   private part (`d`), shares a `kid` with the current key, or matches the
   `ATPROTO_PRIVATE_KEY` public key.
2. **Publish them.** `/.well-known/jwks.json` lists the current key first, then
   the previous ones. Tokens are still signed only with the current key.
3. **A helper.** `scripts/public-jwk.mjs`: reads a base64 private key from
   stdin and prints the base64 public JWK, so the old key's public half can be
   kept without copying the private key anywhere.
4. **README.** Replace "the code doesn't do this yet" with the steps: put the
   old key's public half in `EXTERNAL_MCP_PREVIOUS_PUBLIC_KEYS`, set the new
   `EXTERNAL_MCP_SIGNING_KEY`, deploy, and after at least 30 minutes (the token
   lifetime) remove the old public key.

## Check

`npm test` passes, with tests for: the JWKS listing both keys; tokens signed
only by the current key; each refusal in step 1; the helper's output matching
the published key.

## Rules

New branch from the latest `main`, open a PR, don't merge: `main` deploys on
every push. Fictional keys only. Plain, short sentences. No em dashes.
