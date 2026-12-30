import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import {
  extractCatalogCliCommands,
  HARNESS_BINARIES,
  resolveHarnessBinaries,
  scanOarBoundary,
} from './oar-boundary-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

function makeTempRepo() {
  return mkdtempSync(join(tmpdir(), 'oar-boundary-gate-test-'));
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

describe('oar-boundary-gate', () => {
  it('stays aligned with every non-null cliCommand in OAR_HARNESS_CATALOG', () => {
    const catalogSource = readFileSync(
      join(REPO_ROOT, 'packages/shared/src/contracts/oar-harnesses.ts'),
      'utf8',
    );
    const catalogCommands = extractCatalogCliCommands(catalogSource);
    assert.ok(
      catalogCommands.length >= 15,
      `expected >= 15 catalog commands, got ${catalogCommands.length}`,
    );
    const resolved = new Set(resolveHarnessBinaries(REPO_ROOT));
    for (const cmd of catalogCommands) {
      assert.ok(HARNESS_BINARIES.includes(cmd), `missing ${cmd} in HARNESS_BINARIES`);
      assert.ok(resolved.has(cmd), `missing ${cmd} in resolveHarnessBinaries`);
    }
  });

  it('rejects spawns of newly declared catalog cliCommands outside packages/oar-runtime/src', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'packages/shared/src/contracts/oar-harnesses.ts',
        "export const OAR_HARNESS_CATALOG = Object.freeze({\n  newharness: Object.freeze({ id: 'newharness', cliCommand: 'newharness-cli' }),\n});\nexport function nativeInstructionFilesForHarness() { return []; }\n",
      );
      writeRel(
        root,
        'apps/server/src/services/bad-catalog-spawn.ts',
        "import { spawn } from 'node:child_process';\nexport const p = () => spawn('newharness-cli', ['--version']);\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 1);
      assert.equal(res.violations[0].rule, 'harness_binary_spawn');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects direct harness binary spawn outside packages/oar-runtime/src', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/services/bad-spawn.ts',
        "import { spawn } from 'node:child_process';\nexport const p = () => spawn('claude', ['--version']);\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 1);
      assert.equal(res.violations[0].rule, 'harness_binary_spawn');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects direct harness execFile in packages/shared/src', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'packages/shared/src/bad-exec.ts',
        "import { execFile } from 'node:child_process';\nexport const p = () => execFile('codex', ['--version']);\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations[0].rule, 'harness_binary_spawn');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects direct harness home path reads outside packages/oar-runtime/src', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/daemon/src/bad-home.ts',
        "import { homedir } from 'node:os';\nimport { join } from 'node:path';\nexport const p = join(homedir(), '.claude', 'settings.json');\nexport const p2 = join(homedir(), '.codex', 'auth.json');\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.ok(res.violations.every((v) => v.rule === 'harness_home_path'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows harness home paths and spawns inside packages/oar-runtime/src', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'packages/oar-runtime/src/adapter-control.ts',
        "import { join } from 'node:path';\nexport const p = join('/tmp', '.claude');\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, true);
      assert.equal(res.violations.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects ad-hoc abort()+deliver() cut-in wrappers outside packages/oar-runtime/src (#8546)', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/bad-cut-in.ts',
        [
          'export async function adHocSteer(session: { abort: () => Promise<void>; deliver: (t: string) => Promise<void> }, text: string) {',
          '  await session.abort();',
          '  return await session.deliver(text);',
          '}',
        ].join('\n'),
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.rule === 'adhoc_cut_in_wrapper'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects duplicate createOarRuntimeClient wrappers outside packages/oar-runtime/src (#8529)', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/services/coordinator/oar-coordinator-runtime.ts',
        'export function createOarRuntimeClient() { return {}; }\n',
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.rule === 'duplicate_runtime_client_factory'));
      assert.ok(res.violations.some((v) => v.rule === 'coordinator_shared_runtime_factory'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects split Coordinator-only model allowlists (#8529)', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/services/coordinator/models.ts',
        "export const COORDINATOR_MODEL_ALLOWLIST = ['claude-sonnet-4-6'] as const;\n",
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, false);
      assert.ok(res.violations.some((v) => v.rule === 'coordinator_split_model_allowlist'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes when Coordinator runtime delegates to createOarRuntimeClientFor and openOarRuntimeSession (#8529)', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/services/coordinator/oar-coordinator-runtime.ts',
        [
          "import { createOarRuntimeClientFor, openOarRuntimeSession } from '@cairn/oar-runtime';",
          'export const refs = [createOarRuntimeClientFor, openOarRuntimeSession];',
        ].join('\n'),
      );
      const res = scanOarBoundary(root);
      assert.equal(res.ok, true);
      assert.equal(res.violations.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
