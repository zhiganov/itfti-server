import express from 'express';
import { pathToFileURL } from 'node:url';
import { PORT } from './config.js';

export function createApp() {
  const app = express();
  app.get('/health', (req, res) => {
    res.json({ ok: true });
  });
  return app;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createApp().listen(PORT, () => {
    console.log(`itfti-server listening on ${PORT}`);
  });
}
