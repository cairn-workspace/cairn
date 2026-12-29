import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import {
  analyzeSourceForDuneViolations,
  runDuneSlotGate,
  validateRatchetConfig,
} from './dune-slot-gate.mjs';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

test('catches external todo.phase mutation including aliased table import', () => {
  const src = `
    import { todo as todoTbl } from '../../db/schema.js';
    export function badWriter(db: any, id: string) {
      db.update(todoTbl).set({ phase: 'done' }).where(id).run();
    }
  `;
  const findings = analyzeSourceForDuneViolations('apps/server/src/services/other/rogue.ts', src);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'single-writer:todo.phase');
});

test('allows canonical owner module and ignores read-only select queries', () => {
  const ownerSrc = `
    import { todo } from '../../db/schema.js';
    export function setPhase(db: any) {
      db.update(todo).set({ phase: 'done' }).run();
    }
  `;
  assert.deepEqual(
    analyzeSourceForDuneViolations('apps/server/src/services/tasks/todo-writers.ts', ownerSrc),
    [],
  );

  const readOnlySrc = `
    import { todo, project } from '../../db/schema.js';
    export function readState(db: any) {
      return [db.select().from(todo).all(), db.select().from(project).all()];
    }
  `;
  assert.deepEqual(
    analyzeSourceForDuneViolations('apps/server/src/services/other/reader.ts', readOnlySrc),
    [],
  );
});

test('catches external deleteProject and role if/else bypass in engine modules', () => {
  const delSrc = `
    import { project } from '../../db/schema.js';
    export function rogueDelete(db: any) {
      db.delete(project).run();
    }
  `;
  const delFindings = analyzeSourceForDuneViolations(
    'apps/server/src/services/other/cleanup.ts',
    delSrc,
  );
  assert.equal(delFindings.length, 1);
  assert.equal(delFindings[0].rule, 'single-writer:deleteProject');

  const roleSrc = `
    export function route(session: { kind: string }) {
      if (session.kind === 'helper') {
        return 'bypass';
      }
      return 'normal';
    }
  `;
  const roleFindings = analyzeSourceForDuneViolations(
    'packages/oar-runtime/src/stream-router.ts',
    roleSrc,
  );
  assert.equal(roleFindings.length, 1);
  assert.equal(roleFindings[0].rule, 'role-bypass');
});

test('validateRatchetConfig rejects expired entries, missing approvedRef, and ratchet ceiling growth', () => {
  const expired = validateRatchetConfig(
    {
      maxExceptions: 1,
      exceptions: [
        {
          rule: 'single-writer:todo.phase',
          filePath: 'apps/server/src/services/other/legacy.ts',
          approvedRef: 'PR#8181',
          expiresAt: '2026-12-01',
          reason: 'legacy path',
        },
      ],
    },
    '2026-12-29',
  );
  assert.equal(expired.ok, false);
  assert.ok(expired.errors.some((e) => e.includes('expired')));

  const missingApproval = validateRatchetConfig(
    {
      maxExceptions: 1,
      exceptions: [
        {
          rule: 'role-bypass',
          filePath: 'packages/oar-runtime/src/foo.ts',
          approvedRef: '',
          expiresAt: '2027-06-01',
          reason: 'temporary',
        },
        {
          rule: 'single-writer:deleteTodo',
          filePath: 'apps/server/src/services/other/bar.ts',
          approvedRef: 'PR#1',
          expiresAt: '2027-06-01',
          reason: 'temporary',
        },
      ],
    },
    '2026-12-29',
  );
  assert.equal(missingApproval.ok, false);
  assert.ok(missingApproval.errors.some((e) => e.includes('approvedRef')));
  assert.ok(missingApproval.errors.some((e) => e.includes('maxExceptions')));
});

test('runDuneSlotGate fails on synthetic un-allowlisted violation and passes once routed through canonical owner', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dune-gate-test-'));
  try {
    mkdirSync(join(dir, 'apps/server/src/services/other'), { recursive: true });
    mkdirSync(join(dir, 'apps/server/src/services/tasks'), { recursive: true });
    mkdirSync(join(dir, 'scripts/gates'), { recursive: true });
    writeFileSync(
      join(dir, 'scripts/gates/dune-slot-ratchet.json'),
      JSON.stringify({ maxExceptions: 0, exceptions: [] }),
    );
    writeFileSync(
      join(dir, 'apps/server/src/services/other/bad.ts'),
      "import { todo } from '../../db/schema.js';\nexport const f = (db: any) => db.update(todo).set({ phase: 'done' }).run();\n",
    );
    const failed = runDuneSlotGate(dir, { nowIso: '2026-12-29' });
    assert.equal(failed.ok, false);
    assert.ok(failed.errors.some((e) => e.includes('single-writer:todo.phase')));

    rmSync(join(dir, 'apps/server/src/services/other/bad.ts'));
    writeFileSync(
      join(dir, 'apps/server/src/services/tasks/todo-writers.ts'),
      "import { todo } from '../../db/schema.js';\nexport const f = (db: any) => db.update(todo).set({ phase: 'done' }).run();\n",
    );
    const passed = runDuneSlotGate(dir, { nowIso: '2026-12-29' });
    assert.equal(passed.ok, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('repository passes dune-slot-gate cleanly with current monotonic ratchet', () => {
  const res = runDuneSlotGate(REPO_ROOT, { nowIso: '2026-12-29' });
  assert.equal(res.ok, true, res.errors.join('\n'));
});

test('catches external session.status mutation and allows canonical session-writers owner', () => {
  const rogueSrc = `
    import { session as sessionTbl } from '../../db/schema.js';
    export function rogueStatus(db: any, id: string) {
      db.update(sessionTbl).set({ status: 'active' }).where(id).run();
    }
  `;
  const findings = analyzeSourceForDuneViolations(
    'apps/server/src/services/oar/rogue-session.ts',
    rogueSrc,
  );
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, 'single-writer:session.status');

  const ownerSrc = `
    import { session } from '../../db/schema.js';
    export function writeStatus(db: any, id: string) {
      db.update(session).set({ status: 'active' }).where(id).run();
    }
  `;
  assert.deepEqual(
    analyzeSourceForDuneViolations('apps/server/src/services/oar/session-writers.ts', ownerSrc),
    [],
  );
});
