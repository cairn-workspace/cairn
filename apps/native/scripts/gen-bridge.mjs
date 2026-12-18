import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const source = join(here, '../../tauri/src-tauri/src/bridge.js');
const out = join(here, '../src/core/bridge.gen.ts');

export function renderBridge(js) {
  return `export const DESKTOP_BRIDGE_SCRIPT = ${JSON.stringify(js)};\n`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(out, renderBridge(readFileSync(source, 'utf8')));
  console.log(`wrote ${out}`);
}
