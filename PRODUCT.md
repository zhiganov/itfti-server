# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

**Primary: profile owners.** They use a connected app such as OpenCode to prepare, review, and publish a public ItFtI impact profile. They need to know which account will publish, what will change, and who is asking for their approval.

**Secondary: public readers and integration developers.** Readers look up published profiles without signing in. Developers use the hosted MCP and public API to connect their apps to those profiles.

## Product Purpose

`itfti-server` connects assistants to account-owned ItFtI profiles and makes the published profiles searchable. This repo owns the hosted MCP, the public index and API, and the browser pages for consent, sign-in, and write confirmation. [The ItFtI website repository](https://github.com/zhiganov/itfti-website) owns the website and the profile app.

Success for a profile owner means approving an exact public change and getting a working public profile link. Drafting and revising a profile do not publish it.

## Positioning

A published profile is an `org.itfti.profile` record in the owner's ATProto account. The hosted index makes profiles discoverable across account servers. The owner's account remains the source of the record.

## Operating Context

- The profile owner starts in a connected app, reviews permissions in the browser, signs in with Bluesky, then returns to the app.
- Before approval, show the signed-in account and the exact changes. If the profile changed since the draft was prepared, show a fresh diff and ask again.
- The server checks the profile version before writing and reads the record back before reporting success.

## Capabilities and Constraints

- Browser confirmation is the default for updates and is always required for first publication and removal.
- A profile owner can grant a connected app permission to publish updates to an existing profile. The app is responsible for showing the changes and asking for explicit approval before publishing. The server checks the connection's grant and the exact draft; it cannot verify what the app showed the person.
- The grant applies to one connection. Revoking publishing permission keeps that connection signed in. Signing out revokes the service's access.
- The service stores an index of public records and the state needed for sign-in and pending actions. Private evidence stays out of the service.

## Personal Profiles and Project Pages

Personal profiles describe the account owner's contributions and link to the projects' own public work. The current `org.itfti.profile` record is a person's self-published account of their impact.

- **Open Facilitation Library (OFL):** Pilot an account-owned project page once its maintainers agree who controls the account and who can publish on its behalf. The page must identify OFL as the project and tell readers who speaks for it. Use the pilot to see whether readers can understand and follow OFL's work independently of any one contributor.
- **SENRI:** Describe Artem's role in starting the initiative on his personal profile and link to the [public dashboard prototype](https://senri-dashboard.netlify.app). Consider a separate page once stewardship is agreed and the group has public material it is ready to stand behind.
- **ItFtI:** Keep [itfti.org](https://itfti.org) as the project home. Artem's profile already explains his role. Revisit an account-owned ItFtI page after the OFL pilot.

## Brand Commitments

Use **ItFtI** for the product, **Bluesky** for sign-in, and **connected app** for the app that started the flow. The [ItFtI website](https://itfti.org) is the existing brand reference. The server's browser pages link to the source code under its AGPL license.

## Product Principles

- **Keep public writes deliberate.** Preparing a draft does not publish it. The person sees what will change before granting approval for that write.
- **Make delegated authority explicit.** Say what the connected app can do, who asks for approval, and how to revoke the grant.
- **Keep the way back clear.** Name the return destination, offer Cancel, and preserve the permission choice on retries while sign-in is valid.
- **Support discovery without sign-in.** Reading and searching published profiles does not require account access.

## Accessibility & Inclusion

Keep the Bluesky handle label and example visible while the person types and associate both with the field. Use plain-language errors that say how to retry or start again.

## Evidence on Hand

- [Profile publishing approval decision](docs/plans/2026-12-02-profile-publishing-approval.md): the approval flow, trust boundary, and revocation.
- [Hosted MCP verification](docs/verification-2026-12-02.md): dated observations from OpenCode and HTTPS checks, with their coverage limits.
- [Auth tests](tests/auth.test.js), [callback tests](tests/callback.test.js), and [confirmation tests](tests/confirm.test.js): executable examples of the sign-in, recovery, and write approval flows.
