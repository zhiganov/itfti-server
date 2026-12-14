import { CERTIFIED_COLLECTIONS, SCOPE } from '../rules/config.js';

// The MCP asks for the collections its tools write: every ItFtI collection the
// app asks for. The app also asks to write groups' shared work (#117) and
// Certified's organisation profile (#136); the MCP has no tools for those, so
// it leaves them out.
// The MCP has no tools for shared work, Certified or guilds, so it doesn't ask for them.
export const MCP_UNUSED_SCOPES = ['space:org.itfti.work?authority=*', ...CERTIFIED_COLLECTIONS.map((nsid) => `repo:${nsid}`), 'repo:org.itfti.group', 'repo:org.itfti.supports'];
export const SERVER_SCOPE = SCOPE.split(' ').filter((scope) => !MCP_UNUSED_SCOPES.includes(scope)).join(' ');
