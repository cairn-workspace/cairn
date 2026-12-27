import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const OUR_OWN =
  /verify-mac-|tw-dev|mac mini|omarchy|review-hold|github-overlap|In Cairn repositor/i;

test('model-facing text names nothing that only exists in our own setup', () => {
  const files = globSync(
    [
      'packages/shared/src/prompts/**/*.ts',
      'apps/server/src/prompts/**/*.ts',
      'apps/server/src/services/coordinator/**/*.ts',
      'apps/server/src/services/tasks/task-ship.ts',
    ],
    { cwd: ROOT },
  );
  expect(files.length).toBeGreaterThan(20);
  const hits = files.flatMap((file) =>
    readFileSync(resolve(ROOT, file), 'utf8')
      .split('\n')
      .flatMap((line, i) => (OUR_OWN.test(line) ? [`${file}:${i + 1}`] : [])),
  );
  expect(hits).toEqual([]);
});
