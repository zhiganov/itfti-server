import { SCOPE } from '../rules/config.js';

// The MCP asks for the collections its tools write. Since funding tools exist
// (impact-to-funding#211, slice 4), that is every collection the app asks for.
// A collection with no MCP tools would be listed here and left out.
export const MCP_UNUSED_SCOPES = [];
export const SERVER_SCOPE = SCOPE.split(' ').filter((scope) => !MCP_UNUSED_SCOPES.includes(scope)).join(' ');
