// Bundles src/sw.ts into a standalone, dependency-free service worker at dist/sw.js.
import { build } from 'esbuild';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

await build({
  entryPoints: [resolve(root, 'src', 'sw.ts')],
  outfile: resolve(root, 'dist', 'sw.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: false,
  legalComments: 'none',
  banner: { js: '/* @tingping/web service worker - Apache-2.0, Copyright 2026 InnvoSols Technologies */' },
  logLevel: 'warning',
});
