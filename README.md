# itfti-server

The hosted server behind `mcp.itfti.org`. It does two things for ItF impact profiles (`org.itfti.profile` records in people's own ATProto accounts):

- **Public profile index.** It collects published profiles from the network so they can be listed and searched.
- **Profile MCP.** Coding agents can read, prepare and publish a person's profile after they sign in with their own Bluesky account. Every publish or unpublish needs the person to confirm the exact change on a page at `mcp.itfti.org`.

Profiles stay in each person's own account. The server keeps an index of public records and the sign-in sessions people create through the MCP. It never stores private evidence.

Status: planned, not built. The decision and scope are on [impact-to-funding #168](https://github.com/zhiganov/impact-to-funding/issues/168), and the build plan is in [docs/plans](docs/plans/).

Related:

- [itfti-website](https://github.com/zhiganov/itfti-website): itfti.org and the profile app at app.itfti.org.
- [impact-to-funding](https://github.com/zhiganov/impact-to-funding): the ItF skill and its local library MCP.
- [Avails](https://github.com/Citizen-Infra/avails): the source of the MCP sign-in design this server reuses.

## Licence

[GNU Affero General Public License v3.0](LICENSE).
