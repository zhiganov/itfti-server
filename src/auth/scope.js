import { CERTIFIED_COLLECTIONS, COLLECTION, SCOPE } from '../rules/config.js';
import { CONTRIBUTION, FUNDING, PROJECT, THEORY } from '../rules/projects.js';
import { GROUP, SUPPORTS } from '../rules/guilds.js';

// The MCP asks for the collections its tools write: every ItFtI collection the
// app asks for, guilds included (#84). The app also asks to write groups'
// shared work (#117) and Certified's organisation profile (#136); the MCP has
// no tools for those, so it leaves them out.
export const MCP_UNUSED_SCOPES = ['space:org.itfti.work?authority=*', ...CERTIFIED_COLLECTIONS.map((nsid) => `repo:${nsid}`)];
export const SERVER_SCOPE = SCOPE.split(' ').filter((scope) => !MCP_UNUSED_SCOPES.includes(scope)).join(' ');

// Every MCP sign-in grants this. Reads and session tools need nothing more.
export const BASE_SCOPE = 'atproto';
const repo = (...collections) => collections.map((nsid) => `repo:${nsid}`);
// The scopes each kind of MCP tool needs, for its securitySchemes (OpenAI Apps SDK).
export const TOOL_SCOPES = Object.freeze({
  read: [BASE_SCOPE],
  profile: [BASE_SCOPE, ...repo(COLLECTION)],
  project: [BASE_SCOPE, ...repo(PROJECT, THEORY)],
  projectAndFunding: [BASE_SCOPE, ...repo(PROJECT, THEORY, FUNDING)],
  contribution: [BASE_SCOPE, ...repo(CONTRIBUTION)],
  // A guild's record and its supports are one approval (hasGuildScope).
  guild: [BASE_SCOPE, ...repo(GROUP, SUPPORTS)],
  // project_publish also takes a guild's theory of change, under the guild's
  // approval (hasGuildTheoryScope); theory_unpublish removes one.
  projectFundingAndGuild: [BASE_SCOPE, ...repo(PROJECT, THEORY, FUNDING, GROUP, SUPPORTS)],
  projectAndGuild: [BASE_SCOPE, ...repo(PROJECT, THEORY, GROUP, SUPPORTS)],
  confirm: [BASE_SCOPE, ...repo(PROJECT, THEORY, FUNDING, CONTRIBUTION, GROUP, SUPPORTS)],
});
