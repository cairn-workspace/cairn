import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, it } from 'node:test';
import { scanMagicConstants } from './magic-constants-gate.mjs';

const GATE_SCRIPT = resolve(import.meta.dirname, 'magic-constants-gate.mjs');

function makeTempRepo() {
  return mkdtempSync(join(tmpdir(), 'magic-constants-gate-test-'));
}

function writeRel(root, rel, content) {
  const full = join(root, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content, 'utf8');
}

describe('magic-constants-gate', () => {
  it('rejects bare consolidated git ref literals outside shared registries', () => {
    const root = makeTempRepo();
    try {
      writeRel(root, 'apps/daemon/src/bad-ref.ts', "export const ref = 'refs/cairn/wip/abc';\n");
      const res = scanMagicConstants(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 1);
      assert.equal(res.violations[0].rule, 'git_ref_literal');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects bare consolidated x-cairn-* header literals outside shared registries', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/bad-header.ts',
        "export const h1 = 'x-cairn-owner-channel';\nexport const h2 = 'x-cairn-computer-ack';\n",
      );
      const res = scanMagicConstants(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.ok(res.violations.every((v) => v.rule === 'cairn_header_literal'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects bare consolidated protocol prefixes outside shared registries', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/web/src/bad-prefix.ts',
        "export const branch = 'cairn/conv-';\nexport const ev = 'cairn-page-capture';\n",
      );
      const res = scanMagicConstants(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.ok(res.violations.every((v) => v.rule === 'protocol_prefix_literal'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects redeclarations of consolidated skill and instruction limits outside shared registries', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'apps/server/src/bad-limit.ts',
        'export const MAX_SKILL_TOTAL_BYTES = 2_000_000;\nexport const MAX_COMPUTER_SKILLS = 300;\n',
      );
      const res = scanMagicConstants(root);
      assert.equal(res.ok, false);
      assert.equal(res.violations.length, 2);
      assert.ok(res.violations.every((v) => v.rule === 'limit_redeclaration'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('allows declarations inside single-source-of-truth registry files and test files', () => {
    const root = makeTempRepo();
    try {
      writeRel(
        root,
        'packages/shared/src/brand.ts',
        "export const WIP_REF_PREFIX = 'refs/cairn/wip/';\nexport const OWNER_CHANNEL_HEADER = 'x-cairn-owner-channel';\nexport const PAGE_CAPTURE_REQUEST = 'cairn-page-capture';\n",
      );
      writeRel(
        root,
        'packages/shared/src/protocol/computer.ts',
        "export const COMPUTER_ACK_HEADER = 'x-cairn-computer-ack';\n",
      );
      writeRel(
        root,
        'packages/shared/src/records/skill.ts',
        'export const MAX_SKILL_TOTAL_BYTES = 2_000_000;\n',
      );
      writeRel(
        root,
        'apps/server/test/allowed-fixture.test.ts',
        "export const ref = 'refs/cairn/wip/test';\n",
      );
      const res = scanMagicConstants(root);
      assert.equal(res.ok, true);
      assert.equal(res.violations.length, 0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exits with code 2 when scanned file count falls below MAGIC_CONSTANTS_MIN_FILES', () => {
    const root = makeTempRepo();
    try {
      writeRel(root, 'apps/server/src/ok.ts', 'export const ok = true;\n');
      const run = spawnSync(process.execPath, [GATE_SCRIPT, '--root', root], {
        encoding: 'utf8',
        env: { ...process.env, MAGIC_CONSTANTS_MIN_FILES: '999' },
      });
      assert.equal(run.status, 2);
      assert.match(run.stderr, /only saw 1 files \(expected >= 999\)/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
