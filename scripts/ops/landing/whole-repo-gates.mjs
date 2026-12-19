import { spawnSync } from 'node:child_process';

export const WHOLE_REPO_GATES = [
  { name: 'type-escape-ratchet', command: ['node', 'scripts/gates/type-escape-ratchet.mjs'] },
  { name: 'file-lines-ratchet', command: ['node', 'scripts/gates/file-lines-ratchet.mjs'] },
  { name: 'import-cycle-gate', command: ['node', 'scripts/gates/import-cycle-gate.mjs'] },
  {
    name: 'unicode-text-matching-gate',
    command: ['node', 'scripts/gates/unicode-text-matching-gate.mjs'],
  },
  { name: 'oar-boundary-gate', command: ['node', 'scripts/gates/oar-boundary-gate.mjs'] },
  { name: 'migration-main-gate', command: ['node', 'scripts/gates/migration-main-gate.mjs'] },
];

export const OPS_LANDING_TESTS = [
  'scripts/ops/landing/merge-queue-invariants.test.mjs',
  'scripts/ops/landing/push-queue.test.mjs',
  'scripts/ops/landing/whole-repo-gates.test.mjs',
  'scripts/ops/landing/main-guard.test.mjs',
  'scripts/ops/landing/rebase-equivalence.test.mjs',
  'scripts/ops/landing/preflight-fast-gate.test.mjs',
];

export const OPS_LANDING_GATE = {
  name: 'ops-landing-tests',
  command: ['node', '--test', ...OPS_LANDING_TESTS],
};

export function opsScriptsChanged({ cwd, from, to, spawn = spawnSync }) {
  const diff = spawn('git', ['diff', '--name-only', from, to, '--', 'scripts/ops'], {
    cwd,
    encoding: 'utf8',
  });
  if (diff.status !== 0) return [`git diff ${from} ${to} failed`];
  return (diff.stdout ?? '').split('\n').filter((line) => line !== '');
}

export function runWholeRepoGates({ cwd, gates = WHOLE_REPO_GATES, spawn = spawnSync }) {
  for (const gate of gates) {
    const [file, ...args] = gate.command;
    const result = spawn(file, args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 });
    if (result.status !== 0) {
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error?.message ?? ''}`;
      return { ok: false, gate: gate.name, output: output.trim() };
    }
  }
  return { ok: true };
}
