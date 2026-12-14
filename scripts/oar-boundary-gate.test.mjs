import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { scanOarBoundary } from './oar-boundary-gate.mjs';

function makeTempRepo() {
  return mkdtempSync(join(tmpdir(), 'oar-boundary-gate-test-'));
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

describe('oar-boundary-gate', () => {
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
});
