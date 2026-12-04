// Marks dist/cjs as CommonJS so Node and TypeScript treat the dual build correctly.
import { writeFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';

const cjsDir = resolve(process.cwd(), 'dist', 'cjs');
if (!existsSync(cjsDir)) {
  console.error(`post-build: ${cjsDir} does not exist; did the CJS build run?`);
  process.exit(1);
}
writeFileSync(resolve(cjsDir, 'package.json'), JSON.stringify({ type: 'commonjs' }, null, 2) + '\n');
writeFileSync(
  resolve(process.cwd(), 'dist', 'esm', 'package.json'),
  JSON.stringify({ type: 'module' }, null, 2) + '\n',
);
