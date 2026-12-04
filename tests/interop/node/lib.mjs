// Shared plumbing for the interop scripts: the built npm packages, `ws`, and JSON-lines output.
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const npmRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'npm');

/** Imports a workspace package's ESM build, e.g. `load('core')`. Run `npm run build` in npm/ first. */
export function load(pkg) {
  return import(pathToFileURL(join(npmRoot, pkg, 'dist', 'esm', 'index.js')).href);
}

/** The `ws` package from the npm workspace's node_modules. */
export const WebSocket = createRequire(join(npmRoot, 'package.json'))('ws');

/** One JSON object per stdout line: the Python side reads these. */
export function emit(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

/** Resolves when the parent closes our stdin (or sends SIGTERM): the signal to shut down. */
export function untilParentCloses() {
  return new Promise((resolve) => {
    process.stdin.resume();
    process.stdin.on('end', resolve);
    process.stdin.on('close', resolve);
    process.on('SIGTERM', resolve);
  });
}

export const silentLogger = { debug() {}, info() {}, warn() {}, error() {} };
