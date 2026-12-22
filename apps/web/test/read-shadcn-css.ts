import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SHADCN_CSS_PATH = resolve(import.meta.dirname, '../src/styles/shadcn.css');
const SHARED_TOKENS_PATH = resolve(
  import.meta.dirname,
  '../../../packages/shared/src/styles/tokens.css',
);

export function readShadcnCss(): string {
  const shadcn = readFileSync(SHADCN_CSS_PATH, 'utf8')
    .replace(/@import\s+["']@cairn\/shared\/styles\/tokens\.css["'];?\s*/, '')
    .trimEnd();
  const tokens = readFileSync(SHARED_TOKENS_PATH, 'utf8').trimStart();
  return `${shadcn}\n\n${tokens}`;
}
