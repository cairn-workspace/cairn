#!/usr/bin/env node
/** Walks the client in random orders (apps/nsh/feature-map/random-walk.ts) and reports what broke. */
import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { syncSoakFailureIssues } from '../ops/verify/self-use-failure-intake.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '../..');
const APP = join(ROOT, 'apps/nsh');
const FILES = 4;

/** Seeds of a day never come back on another day, so that every night walks new orders. */
export const seedOfDay = (now) => Math.floor(now / 86_400_000) * 1000;

export function plan({ seed, walks }) {
  const each = Math.ceil(walks / FILES);
  return Array.from({ length: FILES }, (_, i) => ({
    seed: seed + i * each,
    walks: Math.min(each, walks - i * each),
  })).filter((part) => part.walks > 0);
}

export const repro = (seed, steps) =>
  `node scripts/testing/nsh-ui-walk.mjs --seed ${seed} --walks 1 --steps ${steps}`;

/** The walks `nsh test` printed: how many passed, and for each failed one its seed, problem and steps. */
export function readWalks(output) {
  const passed = (output.match(/^✓ .*› walk \d+:/gm) ?? []).length;
  const failed = [...output.matchAll(/^✗ .*› walk (\d+):.*\n((?: {4}.*\n?)*)/gm)].map(
    ([, seed, text]) => {
      const lines = text
        .split('\n')
        .map((line) => line.slice(4))
        .filter((line) => line && !line.startsWith('at ') && !line.startsWith('on screen'));
      const steps = lines.indexOf('after:');
      return {
        seed: Number(seed),
        problem: lines.slice(0, steps < 0 ? 1 : steps).join(' '),
        steps: steps < 0 ? [] : lines.slice(steps + 1).map((line) => line.trim()),
      };
    },
  );
  return { passed, failed };
}

function main() {
  const { values } = parseArgs({
    options: {
      seed: { type: 'string', default: String(seedOfDay(Date.now())) },
      walks: { type: 'string', default: '12' },
      steps: { type: 'string', default: '25' },
      'nsh-dir': { type: 'string' },
      'sync-issues': { type: 'boolean', default: false },
    },
  });
  const [seed, walks, steps] = [values.seed, values.walks, values.steps].map(Number);
  const startedAt = new Date().toISOString();
  const env = { ...process.env };
  if (values['nsh-dir']) {
    const installed = spawnSync(
      process.execPath,
      [join(ROOT, 'scripts/testing/install-nsh.mjs'), '--dest', values['nsh-dir']],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] },
    );
    if (installed.status !== 0) return 1;
    env.PATH = [...installed.stdout.trim().split('\n'), env.PATH].join(delimiter);
  }
  const entries = plan({ seed, walks }).map((part, i) => {
    const entry = join(APP, 'feature-map', `UiWalk${i}.test.tsx`);
    const input = JSON.stringify({ ...part, steps, reduce: true });
    writeFileSync(
      entry,
      `import { declareWalks } from "./random-walk";\n\ndeclareWalks(${input});\n`,
    );
    return entry;
  });
  let run;
  try {
    run = spawnSync(
      'nsh',
      ['test', '-j', String(FILES), ...entries.map((entry) => relative(APP, entry))],
      { cwd: APP, env, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 },
    );
  } finally {
    for (const entry of entries) rmSync(entry, { force: true });
  }
  const output = `${run.stdout ?? ''}\n${run.stderr ?? ''}`;
  const { passed, failed } = readWalks(output);
  const missing = walks - passed - failed.length;
  console.log(`ui-walk: ${passed} passed, ${failed.length} failed, ${missing} did not run`);
  for (const one of failed) {
    console.log(
      `\n${one.problem}\n  ${one.steps.join('\n  ')}\n  again: ${repro(one.seed, steps)}`,
    );
  }
  if (missing > 0) console.log(`\n${run.error?.message ?? output.slice(-3000)}`);
  if (values['sync-issues']) {
    const findings = failed.map((one) => ({
      invariant: 'ui-walk',
      detail: one.problem,
      reproCommand: `${repro(one.seed, steps)}; steps: ${one.steps.join(' → ')}`,
    }));
    if (missing > 0)
      findings.push({ invariant: 'ui-walk', detail: 'walks did not run; read the unit’s journal' });
    syncSoakFailureIssues({
      report: { mode: 'ui-walk', startedAt, finishedAt: new Date().toISOString(), findings },
      evidenceCommand: failed[0] ? repro(failed[0].seed, steps) : repro(seed, steps),
    });
  }
  return failed.length + missing > 0 ? 1 : 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = main();
}
