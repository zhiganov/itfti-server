import { CERTIFIED_COLLECTIONS, COLLECTION, SCOPE } from '../rules/config.js';
import { CONTRIBUTION, FUNDING, PROJECT, THEORY } from '../rules/projects.js';

// The MCP asks for the collections its tools write: every ItFtI collection the
// app asks for. The app also asks to write groups' shared work (#117) and
// Certified's organisation profile (#136); the MCP has no tools for those, so
// it leaves them out.
// The MCP has no tools for shared work, Certified or guilds, so it doesn't ask for them.
export const MCP_UNUSED_SCOPES = ['space:org.itfti.work?authority=*', ...CERTIFIED_COLLECTIONS.map((nsid) => `repo:${nsid}`), 'repo:org.itfti.group', 'repo:org.itfti.supports'];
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
  confirm: [BASE_SCOPE, ...repo(PROJECT, THEORY, FUNDING, CONTRIBUTION)],
});
