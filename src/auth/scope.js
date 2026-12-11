import { SCOPE } from '../rules/config.js';

// The app asks for every ItFtI collection. The MCP asks only for what its tools
// write: funding records have no MCP tools yet (impact-to-funding#211, slice 4).
export const MCP_UNUSED_SCOPES = ['repo:org.itfti.funding'];
export const SERVER_SCOPE = SCOPE.split(' ').filter((scope) => !MCP_UNUSED_SCOPES.includes(scope)).join(' ');
