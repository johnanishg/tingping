// Copies the tingping service worker shipped in @tingping/web to public/sw.js,
// so it is served from the site root and controls every page.
import { copyFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const source = createRequire(join(root, 'package.json')).resolve('@tingping/web/sw.js');
mkdirSync(join(root, 'public'), { recursive: true });
copyFileSync(source, join(root, 'public', 'sw.js'));
console.log(`copied ${source} -> public/sw.js`);
