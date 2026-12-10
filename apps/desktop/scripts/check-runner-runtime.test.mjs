import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { parse } from 'yaml';
import { makeTestTempDir, releaseTestTempDir } from '../../../scripts/test-tmpdir.mjs';

const repo = resolve(import.meta.dirname, '..', '..', '..');
const RELEASE_WORKFLOWS = ['runner-release.yml', 'desktop-release.yml', 'desktop-mac.yml'];
const RUNNER_GATE = /\bnode\s+(\S*scripts\/check-runner-[\w-]+\.mjs)\s/g;

function writeFile(root, rel, content) {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}

function writeJson(root, rel, value) {
  writeFile(root, rel, `${JSON.stringify(value)}\n`);
}

// Laid out like `stage-runner` deploys the OAR build: the bundled CLI, OAR, and the Pi SDK
// OAR spawns for Pi sessions. The Claude Agent SDK is gone since OAR replaced it.
function stageOarRunner(t) {
  const root = makeTestTempDir('runner-runtime-');
  t.after(() => releaseTestTempDir(root));
  const runner = join(root, 'runner');
  writeJson(runner, 'package.json', {
    name: '@xiechimon/cairn-cli',
    version: '0.2.3',
    type: 'module',
    dependencies: { '@botiverse/oar': '0.145.0' },
  });
  writeFile(runner, 'dist/cli.mjs', 'export {};\n');
  writeJson(runner, 'node_modules/@botiverse/oar/package.json', {
    name: '@botiverse/oar',
    version: '0.145.0',
    type: 'module',
    exports: { '.': { types: './dist/index.d.ts', import: './dist/index.js' } },
    optionalDependencies: { '@earendil-works/pi-coding-agent': '~1.8.0' },
  });
  writeFile(runner, 'node_modules/@botiverse/oar/dist/index.js', 'export {};\n');
  writeJson(runner, 'node_modules/@earendil-works/pi-coding-agent/package.json', {
    name: '@earendil-works/pi-coding-agent',
    version: '1.8.0',
    type: 'module',
    exports: {
      '.': { import: './dist/index.js' },
      './rpc-entry': { import: './dist/bundle/rpc-entry.js' },
    },
  });
  writeFile(runner, 'node_modules/@earendil-works/pi-coding-agent/dist/index.js', 'export {};\n');
  writeFile(
    runner,
    'node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js',
    'export {};\n',
  );
  return runner;
}

function releaseRunnerGates() {
  const gates = [];
  for (const file of RELEASE_WORKFLOWS) {
    const workflow = parse(readFileSync(join(repo, '.github', 'workflows', file), 'utf8'));
    for (const [job, { steps = [] }] of Object.entries(workflow.jobs)) {
      for (const step of steps) {
        const run = String(step.run ?? '');
        for (const [, script] of run.matchAll(RUNNER_GATE)) {
          gates.push({
            where: `${file} ${job} "${step.name}"`,
            script: resolve(repo, step['working-directory'] ?? '.', script),
            shell: step.shell,
            run,
          });
        }
      }
    }
  }
  return gates;
}

function runGate(script, runner) {
  return spawnSync(process.execPath, [script, runner], { encoding: 'utf8' });
}

test('the runner gate of every release workflow passes a staged OAR runner', (t) => {
  const runner = stageOarRunner(t);
  const gates = releaseRunnerGates();
  assert.equal(gates.length, 8, 'runner-release x4, desktop-release x3, desktop-mac x1');
  for (const gate of gates) {
    const result = runGate(gate.script, runner);
    assert.equal(result.status, 0, `${gate.where} rejects an OAR runner: ${result.stderr.trim()}`);
  }
});

test('the runtime gate accepts a staged OAR runner reached through a symlink', (t) => {
  const gate = join(import.meta.dirname, 'check-runner-runtime.mjs');
  const runner = stageOarRunner(t);
  const link = join(dirname(runner), 'runner-link');
  symlinkSync(runner, link, 'junction');
  const result = runGate(gate, link);
  assert.equal(result.status, 0, `a symlinked OAR runner failed: ${result.stderr.trim()}`);
});

test('the runtime gate runs and fails non-zero when invoked through a symlinked script path', (t) => {
  const gate = join(import.meta.dirname, 'check-runner-runtime.mjs');
  const runner = stageOarRunner(t);
  rmSync(join(runner, 'node_modules/@botiverse/oar'), { recursive: true });
  const scriptLink = join(dirname(runner), 'check-runner-runtime-link.mjs');
  symlinkSync(gate, scriptLink);
  const result = runGate(scriptLink, runner);
  assert.equal(
    result.status,
    1,
    `symlinked check-runner-runtime.mjs did not reject a runner missing @botiverse/oar: status=${result.status} stdout=${result.stdout}`,
  );
  assert.ok(result.stderr.includes('@botiverse/oar'), result.stderr);
});

test('the runtime gate rejects a runner without OAR or without the Pi entry OAR spawns', (t) => {
  const gate = join(import.meta.dirname, 'check-runner-runtime.mjs');
  for (const [entry, removed] of [
    ['@botiverse/oar', 'node_modules/@botiverse/oar'],
    [
      '@earendil-works/pi-coding-agent/rpc-entry',
      'node_modules/@earendil-works/pi-coding-agent/dist/bundle/rpc-entry.js',
    ],
  ]) {
    const runner = stageOarRunner(t);
    rmSync(join(runner, removed), { recursive: true });
    const result = runGate(gate, runner);
    assert.equal(result.status, 1, `a runner without ${removed} passed: ${result.stdout}`);
    assert.ok(result.stderr.includes(entry), result.stderr);
  }
});

test('a failing runner gate fails its pwsh step', () => {
  const pwshGates = releaseRunnerGates().filter((gate) => gate.shell === 'pwsh');
  assert.ok(pwshGates.length > 0, 'the Windows runner is gated');
  for (const gate of pwshGates) {
    assert.match(
      gate.run,
      /^\s*\$PSNativeCommandUseErrorActionPreference\s*=\s*\$true\s*$/m,
      `${gate.where}: pwsh runs on after a native command exits non-zero, so the gate never fails the step`,
    );
  }
});
