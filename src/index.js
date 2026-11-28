import express from 'express';
import { pathToFileURL } from 'node:url';
import { PORT, DATA_DIR, JETSTREAM_URL, RELAY_URL } from './config.js';
import { createStore } from './store.js';
import { createIdentity } from './atproto/identity.js';
import { createProfileIndex } from './index/profileIndex.js';
import { createCursorStore, createJetstream, createProfileEventHandler } from './index/jetstream.js';
import { createBackfill } from './index/backfill.js';
import { createIndexRoutes } from './index/routes.js';

export function createApp(deps = {}) {
  const app = express();
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });
  if (deps.profileIndex) app.use(createIndexRoutes({ profileIndex: deps.profileIndex }));
  return app;
}

async function main() {
  const store = createStore({ dir: DATA_DIR, key: process.env.SESSION_ENCRYPTION_KEY });
  const profileIndex = createProfileIndex({ store });
  const cursorStore = createCursorStore(store);
  await store.load();
  store.start();

  const { readProfile } = createIdentity();
  const jetstream = createJetstream({
    url: JETSTREAM_URL,
    cursorStore,
    onEvent: createProfileEventHandler({ profileIndex, readProfile }),
  });
  const backfill = createBackfill({ profileIndex, readProfile, relayUrl: RELAY_URL });
  jetstream.start();
  backfill.start();

  createApp({ profileIndex }).listen(PORT, () => {
    console.log(`itfti-server listening on ${PORT}`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
