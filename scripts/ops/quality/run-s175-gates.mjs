#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { mutationFailureReasons } from './mutation-gate.mjs';

function runJsonGate(scriptPath, args, cwd) {
  const res = spawnSync(process.execPath, [scriptPath, ...args, '--json'], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: process.env.TMPDIR || path.join(os.homedir(), '.cache', 'ctl') },
  });
  let parsed = null;
  try {
    parsed = JSON.parse((res.stdout || '').trim());
  } catch {
    parsed = {
      ok: res.status === 0,
      stdout: (res.stdout || '').trim(),
      stderr: (res.stderr || '').trim(),
    };
  }
  return {
    ok: res.status === 0 && parsed?.ok !== false,
    exitCode: res.status ?? 1,
    result: parsed,
    stderr: (res.stderr || '').trim(),
  };
}

export function runS175Gates({
  cwd = process.cwd(),
  base = 'origin/main',
  minMutationScore = 60,
  simSeeds = 100,
  mutationReport = null,
  mutationTestCmd = null,
  skipSim = false,
} = {}) {
  const opsDir = path.join(cwd, 'scripts/ops/quality');

  const featureInventory = runJsonGate(
    path.join(opsDir, 'feature-inventory-gate.mjs'),
    ['--base', base],
    cwd,
  );

  const sim = skipSim
    ? { ok: true, exitCode: 0, result: { ok: true, skipped: true }, stderr: '' }
    : runJsonGate(
        path.join(opsDir, 'sim-gate.mjs'),
        ['--base', base, '--seeds', String(simSeeds)],
        cwd,
      );

  const mutationArgs = ['--base', base, '--min-score', String(minMutationScore)];
  if (mutationReport) {
    mutationArgs.push('--mutation-report', mutationReport);
  }
  if (mutationTestCmd) {
    mutationArgs.push('--test-cmd', mutationTestCmd);
  }
  const mutation = runJsonGate(path.join(opsDir, 'mutation-gate.mjs'), mutationArgs, cwd);

  const ok = featureInventory.ok && sim.ok && mutation.ok;
  const mutationScore = typeof mutation.result?.score === 'number' ? mutation.result.score : null;

  return {
    ok,
    base,
    mutationScore,
    gates: {
      featureInventory,
      sim,
      mutation,
    },
  };
}

export function runS175GatesCli(
  argv = process.argv.slice(2),
  { cwd = process.cwd(), logger = console } = {},
) {
  const { values } = parseArgs({
    args: argv,
    options: {
      repo: { type: 'string' },
      base: { type: 'string', default: 'origin/main' },
      'min-score': { type: 'string', default: '60' },
      seeds: { type: 'string', default: '100' },
      'mutation-report': { type: 'string' },
      'test-cmd': { type: 'string' },
      'skip-sim': { type: 'boolean', default: false },
      'out-json': { type: 'string' },
      'report-out': { type: 'string' },
      json: { type: 'boolean', default: false },
    },
    strict: true,
  });

  const targetCwd = values.repo ? path.resolve(cwd, values.repo) : cwd;
  const summary = runS175Gates({
    cwd: targetCwd,
    base: values.base,
    minMutationScore: Number.parseFloat(values['min-score']),
    simSeeds: Number.parseInt(values.seeds, 10) || 100,
    mutationReport: values['mutation-report'] ?? null,
    mutationTestCmd: values['test-cmd'] ?? null,
    skipSim: values['skip-sim'],
  });

  const outJsonPath = values['report-out'] || values['out-json'];
  if (outJsonPath) {
    const outPath = path.resolve(targetCwd, outJsonPath);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(
      outPath,
      `${JSON.stringify({ ...summary, mutation_score: summary.mutationScore }, null, 2)}\n`,
      'utf8',
    );
  }

  if (values.json) {
    logger.log(JSON.stringify(summary, null, 2));
  } else {
    logger.log(
      `[s175-gates] ${summary.ok ? 'PASS' : 'FAIL'} featureInventory=${summary.gates.featureInventory.ok ? 'PASS' : 'FAIL'} sim=${summary.gates.sim.ok ? 'PASS' : 'FAIL'} mutation=${summary.gates.mutation.ok ? 'PASS' : 'FAIL'} (score=${summary.mutationScore ?? 'n/a'}%)`,
    );
    if (!summary.gates.mutation.ok) {
      for (const reason of mutationFailureReasons(summary.gates.mutation.result)) {
        logger.log(`[s175-gates] mutation: ${reason}`);
      }
    }
  }
  return summary.ok ? 0 : 1;
}

const isDirectEntry =
  process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isDirectEntry) {
  try {
    process.exitCode = runS175GatesCli();
  } catch (error) {
    console.error(`[s175-gates] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
