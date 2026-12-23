import express from 'express';
import { pathToFileURL } from 'node:url';
import { AXIOM_DATASET, AXIOM_TOKEN, AXIOM_URL, PORT, DATA_DIR, JETSTREAM_URL, RELAY_URL, PUBLIC_BASE_URL } from './config.js';
import { createStore } from './store.js';
import { createTelemetry } from './telemetry.js';
import { createIdentity } from './atproto/identity.js';
import { createProfileIndex } from './index/profileIndex.js';
import { createProjectIndex } from './index/projectIndex.js';
import { createFundingIndex } from './index/fundingIndex.js';
import { createSupportsIndex } from './index/supportsIndex.js';
import { createContributionIndex } from './index/contributionIndex.js';
import { createContributionRoutes, createCursorStore, createGuildRoutes, createJetstream, createProfileEventHandler, createProjectEventHandler } from './index/jetstream.js';
import { createBackfill } from './index/backfill.js';
import { createIndexRoutes } from './index/routes.js';
import { createAuth } from './auth/index.js';
import { createMcpRouter } from './mcp/handler.js';
import { buildReadTools, buildAccountTools } from './mcp/tools.js';
import { createPending } from './confirm/pending.js';
import { createConfirmRoutes } from './confirm/routes.js';
import { createProjects } from './projects.js';
import { createFunding } from './funding.js';
import { createContributions } from './contributions.js';
import { createHandover } from './handover.js';
import { createProjectFields } from './project-fields.js';
import { createGuilds } from './guilds.js';
import { createNotifications } from './notifications.js';
import { createApi } from './rules/api.js';
import { localIndexFetcher } from './index/local-index.js';
import { CONTRIBUTION, FUNDING, PROJECT } from './rules/projects.js';
import { SUPPORTS } from './rules/guilds.js';
import { COLLECTION, RECORD_KEY } from './rules/config.js';
import { buildProjectTools } from './mcp/project-tools.js';
import { createProjectConfirmRoutes } from './confirm/project-routes.js';
import { createProjectAssetRoutes } from './confirm/project-page.js';

export function createApp(deps = {}) {
  const app = express();
  app.set('trust proxy', 1); // Railway's proxy: per-IP limits need the client address
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });
  if (deps.auth) app.use(deps.auth.router);
  app.use(createProjectAssetRoutes());
  if (deps.profileIndex) app.use(createIndexRoutes({ profileIndex: deps.profileIndex, projectIndex: deps.projectIndex, fundingIndex: deps.fundingIndex, supportsIndex: deps.supportsIndex, contributionIndex: deps.contributionIndex }));
  if (deps.identity && deps.profileIndex) {
    const publicBaseUrl = deps.publicBaseUrl || PUBLIC_BASE_URL;
    const logger = deps.logger || console;
    let tools = deps.tools;
    const projects = deps.projects || createProjects();
    const funding = deps.funding || createFunding();
    const handover = deps.handover || createHandover();
    const projectFields = deps.projectFields || createProjectFields();
    const contributions = deps.contributions || createContributions();
    const guilds = deps.guilds || createGuilds();
    // Notifications read the indexes in memory, not this server's public address (#95).
    const notifications = deps.notifications || createNotifications(deps.projectIndex
      ? { api: createApi(localIndexFetcher({ projectIndex: deps.projectIndex, contributionIndex: deps.contributionIndex })) } : {});
    const readTools = { identity: deps.identity, profileIndex: deps.profileIndex, projectIndex: deps.projectIndex, fundingIndex: deps.fundingIndex, projects, suppressed: deps.suppressed };
    // The account tools and the confirmation page exist only where sign-in does.
    if (deps.auth) {
      const pending = deps.pending || createPending({ store: deps.store });
      app.use(createProjectConfirmRoutes({ auth: deps.auth, projects, funding, handover, projectFields, contributions, guilds, pending, store: deps.store, publicBaseUrl, logger }));
      app.use(createConfirmRoutes({ auth: deps.auth, identity: deps.identity, profileIndex: deps.profileIndex, pending, publicBaseUrl, logger }));
      tools ||= [
        ...buildReadTools(readTools),
        ...buildAccountTools({ identity: deps.identity, auth: deps.auth, profileIndex: deps.profileIndex, pending, publicBaseUrl, logger }),
        ...buildProjectTools({ auth: deps.auth, projects, funding, handover, projectFields, contributions, guilds, notifications, pending, publicBaseUrl, waitTimeoutMs: deps.projectWaitTimeoutMs }),
      ];
    }
    app.use(createMcpRouter({ ...readTools, auth: deps.auth, publicBaseUrl, logger, tools, rateLimits: deps.rateLimits, telemetry: deps.telemetry }));
  }
  // The end of the chain: a short plain message, never a stack trace, whatever NODE_ENV is.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    const status = Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) (deps.logger || console).error(`Unhandled error (${err?.name || 'error'})`);
    const message = status === 413 ? 'The request was too large.' : status === 500 ? 'Something went wrong.' : 'The request could not be read.';
    res.status(status).type('text/plain').send(message);
  });
  return app;
}

// Sign-in needs ATPROTO_PRIVATE_KEY and MCP_JWT_SECRET. Without them the index still runs.
async function createAuthFromEnv(store) {
  if (!process.env.ATPROTO_PRIVATE_KEY || !process.env.MCP_JWT_SECRET) {
    console.error('ATPROTO_PRIVATE_KEY or MCP_JWT_SECRET is not set: starting without sign-in routes.');
    return null;
  }
  try {
    return await createAuth({
      store,
      publicBaseUrl: PUBLIC_BASE_URL,
      privateKeyB64: process.env.ATPROTO_PRIVATE_KEY,
      jwtSecret: process.env.MCP_JWT_SECRET,
      externalMcp: {
        resource: process.env.EXTERNAL_MCP_RESOURCE_URL,
        scope: process.env.EXTERNAL_MCP_SCOPE,
        privateKeyB64: process.env.EXTERNAL_MCP_SIGNING_KEY,
      },
    });
  } catch (err) {
    console.error(`Sign-in is disabled: ${err.message}`);
    return null;
  }
}

async function main() {
  const store = createStore({ dir: DATA_DIR, key: process.env.SESSION_ENCRYPTION_KEY });
  const profileIndex = createProfileIndex({ store });
  const projectIndex = createProjectIndex({ store });
  const fundingIndex = createFundingIndex({ store, projectIndex });
  const supportsIndex = createSupportsIndex({ store });
  const contributionIndex = createContributionIndex({ store, projectIndex });
  const pending = createPending({ store });
  const auth = await createAuthFromEnv(store);
  const cursorStore = createCursorStore(store);
  await store.load();
  store.start();

  const identity = createIdentity();
  const { readProfile, readProjects, readFunding, readSupports, readContributions } = identity;
  const jetstream = createJetstream({
    url: JETSTREAM_URL,
    cursorStore,
    routes: [
      { collection: COLLECTION, rkey: RECORD_KEY, onEvent: createProfileEventHandler({ profileIndex, readProfile }) },
      { collection: PROJECT, onEvent: createProjectEventHandler({ projectIndex, readProjects }) },
      { collection: FUNDING, onEvent: createProjectEventHandler({ projectIndex: fundingIndex, readProjects: readFunding, label: 'funding records' }) },
      ...createGuildRoutes({ supportsIndex, readSupports }),
      ...createContributionRoutes({ contributionIndex, readContributions }),
    ],
  });
  const backfill = createBackfill({ profileIndex, readProfile, relayUrl: RELAY_URL });
  // The project index follows the same rules, reading each account's projects.
  const projectBackfill = createBackfill({
    profileIndex: projectIndex, readProfile: readProjects, relayUrl: RELAY_URL, collection: PROJECT, label: 'project',
  });
  const fundingBackfill = createBackfill({
    profileIndex: fundingIndex, readProfile: readFunding, relayUrl: RELAY_URL, collection: FUNDING, label: 'funding record',
  });
  // Listing by supports alone is enough: an account is indexed only for its
  // supports, and each read takes its guild record too.
  const supportsBackfill = createBackfill({
    profileIndex: supportsIndex, readProfile: readSupports, relayUrl: RELAY_URL, collection: SUPPORTS, label: 'guild supports record',
  });
  const contributionBackfill = createBackfill({
    profileIndex: contributionIndex, readProfile: readContributions, relayUrl: RELAY_URL, collection: CONTRIBUTION, label: 'contribution record',
  });
  jetstream.start();
  backfill.start();
  projectBackfill.start();
  fundingBackfill.start();
  supportsBackfill.start();
  contributionBackfill.start();

  const telemetry = createTelemetry({ token: AXIOM_TOKEN, dataset: AXIOM_DATASET, url: AXIOM_URL });
  createApp({ profileIndex, projectIndex, fundingIndex, supportsIndex, contributionIndex, auth, identity, pending, store, telemetry }).listen(PORT, () => {
    console.log(`itfti-server listening on ${PORT}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
