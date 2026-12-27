import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const OUR_OWN =
  /verify-mac-|tw-dev|mac mini|omarchy|review-hold|github-overlap|DEBUGTRACE|In Cairn repositor/i;

test('model-facing text names nothing that only exists in our own setup', () => {
  const files = globSync(
    [
      'packages/shared/src/prompts/**/*.ts',
      'apps/server/src/prompts/**/*.ts',
      'apps/server/src/services/coordinator/**/*.ts',
      'apps/server/src/services/tasks/task-ship.ts',
      'apps/server/src/services/oar/**/*.ts',
      'apps/server/src/services/schedules/**/*.ts',
      'apps/daemon/src/cli-worker-tools.ts',
      'apps/daemon/src/machine-oar-runner/**/*.ts',
      'packages/oar-runtime/src/**/*.ts',
      'packages/shared/src/protocol/**/*.ts',
      'packages/shared/src/records/**/*.ts',
      'packages/shared/src/client-api/**/*.ts',
    ],
    { cwd: ROOT },
  );
  expect(files.length).toBeGreaterThan(200);
  const hits = files.flatMap((file) =>
    readFileSync(resolve(ROOT, file), 'utf8')
      .split('\n')
      .flatMap((line, i) => (OUR_OWN.test(line) ? [`${file}:${i + 1}`] : [])),
  );
  expect(hits).toEqual([]);
});

const HAN = /\p{Script=Han}/u;
const CHINESE_LINES_LEFT = 42;

test('prompt text is written in English, and the Chinese lines left from before only go down', () => {
  const files = globSync(
    [
      'packages/shared/src/prompts/**/*.ts',
      'packages/shared/src/protocol/prompt-protocol-markers.ts',
      'apps/server/src/prompts/**/*.ts',
      'apps/server/src/services/coordinator/delivery-fact.ts',
      'apps/server/src/services/coordinator/wake-state.ts',
      'apps/server/src/services/oar/worker-todo-sync-prompts.ts',
    ],
    { cwd: ROOT },
  );
  const lines = files.flatMap((file) =>
    readFileSync(resolve(ROOT, file), 'utf8')
      .split('\n')
      .filter((line) => HAN.test(line)),
  );
  expect(lines.length).toBeLessThanOrEqual(CHINESE_LINES_LEFT);
});

test('coordinator wake, delivery fact, and worker sync prompts are written in English', () => {
  const files = [
    'apps/server/src/prompts/coordinator-wakes.ts',
    'apps/server/src/services/coordinator/delivery-fact.ts',
    'apps/server/src/services/coordinator/wake-state.ts',
    'apps/server/src/services/oar/worker-todo-sync-prompts.ts',
  ];
  const hits = files.flatMap((file) =>
    readFileSync(resolve(ROOT, file), 'utf8')
      .split('\n')
      .flatMap((line, i) => (HAN.test(line) ? [`${file}:${i + 1}`] : [])),
  );
  expect(hits).toEqual([]);
});
