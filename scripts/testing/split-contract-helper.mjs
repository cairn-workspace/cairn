import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function countLines(filePath) {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

export function checkSplitBudgets(baseDir, entries) {
  const violations = [];
  for (const { file, maxLines } of entries) {
    const actual = countLines(join(baseDir, file));
    if (actual > maxLines) {
      violations.push({ file, actual, maxLines });
    }
  }
  return violations;
}
