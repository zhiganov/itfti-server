// Addresses of app.itfti.org pages. Since itfti-website#163 a page address
// names its account by handle when the handle is known, such as
// /project/citizen-infra.org/<key>, and by DID otherwise. Old DID links still
// open and switch to the handle form. Handles can change, so a record that
// must keep working stores the DID form: permanentProjectUrl.
import { APP_ORIGIN } from './rules/config.js';
import { knownHandle, normaliseHandle } from './rules/addresses.js';
import { permanentProfilePath, profilePath } from './rules/profile.js';
import { permanentProjectPath, projectPath } from './rules/projects.js';
import { guildPath } from './rules/guilds.js';

// A handle the vendored API verified in this process (readIdentity, resolveDid)
// comes first; else a handle the caller already holds, such as an index entry;
// else the DID. No lookup is made for a link.
const addressOf = (did, handle) => knownHandle(did) ? did : normaliseHandle(handle) || did;

export const projectUrl = (did, key, handle) => `${APP_ORIGIN}${projectPath(addressOf(did, handle), key)}`;
export const profileUrl = (did, handle) => `${APP_ORIGIN}${profilePath(addressOf(did, handle))}`;
export const guildUrl = (did, handle) => `${APP_ORIGIN}${guildPath(addressOf(did, handle))}`;
export const permanentProjectUrl = (did, key) => `${APP_ORIGIN}${permanentProjectPath(did, key)}`;
export const permanentProfileUrl = (did) => `${APP_ORIGIN}${permanentProfilePath(did)}`;

// A project or profile page address, in handle or DID form, and nothing else.
// Each part is as encodeURIComponent writes a handle, DID or record key.
const SEGMENT = '[A-Za-z0-9._~%-]+';
const PROJECT_URL = new RegExp(`^${APP_ORIGIN.replace(/[.]/g, '\\.')}/project/${SEGMENT}/${SEGMENT}$`);
const PROFILE_URL = new RegExp(`^${APP_ORIGIN.replace(/[.]/g, '\\.')}/profile/${SEGMENT}$`);
export const isProjectUrl = (url) => typeof url === 'string' && PROJECT_URL.test(url);
export const isProfileUrl = (url) => typeof url === 'string' && PROFILE_URL.test(url);
const GUILD_URL = new RegExp(`^${APP_ORIGIN.replace(/[.]/g, '\\.')}/guild/${SEGMENT}$`);
export const isGuildUrl = (url) => typeof url === 'string' && GUILD_URL.test(url);
