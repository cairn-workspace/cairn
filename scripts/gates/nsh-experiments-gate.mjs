#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { EXPERIMENTS } from '../../apps/nsh/src/lib/experiment-list.ts';

export function overdueExperiments(experiments, now = Date.now()) {
  return Object.entries(experiments)
    .filter(([, { ends }]) => now >= Date.parse(`${ends}T00:00:00Z`) + 24 * 60 * 60 * 1000)
    .map(([id, { issue, ends }]) => ({ id, issue, ends }));
}

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  const overdue = overdueExperiments(EXPERIMENTS);
  for (const { id, issue, ends } of overdue) {
    console.error(
      `experiment "${id}" (#${issue}) ended on ${ends}: finish it and delete its entry in apps/nsh/src/lib/experiment-list.ts, or remove the feature`,
    );
  }
  if (overdue.length > 0) process.exit(1);
  console.log(`${Object.keys(EXPERIMENTS).length} experiments, none past its end date`);
}
