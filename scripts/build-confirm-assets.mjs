import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { PROJECT_ASSET_ROOT } from '../src/confirm/assets/paths.js';

await build({
  entryPoints: {
    diagram: fileURLToPath(new URL('../src/confirm/assets/diagram.js', import.meta.url)),
    'copy-link': fileURLToPath(new URL('../src/confirm/assets/copy-link.js', import.meta.url)),
  },
  outdir: PROJECT_ASSET_ROOT,
  chunkNames: 'chunks/[name]-[hash]',
  bundle: true,
  format: 'esm',
  platform: 'browser',
  splitting: true,
  minify: true,
  legalComments: 'eof',
});
