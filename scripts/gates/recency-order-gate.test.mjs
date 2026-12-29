import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { checkRecencyOrder } from './recency-order-gate.mjs';

function makeTempRepo() {
  return mkdtempSync(join(tmpdir(), 'recency-order-gate-'));
}

test('repo passes recency-order-gate with scanned file count', () => {
  const result = checkRecencyOrder();
  assert.equal(result.ok, true, result.message);
  assert.equal(result.code, 0);
  assert.match(result.message, /\[recency-order-gate\] scanned \d+ files \(min 40\)/);
});

test('gate fails on hand-rolled ascending recency sort unless explicitly annotated', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/nsh/src/lib'), { recursive: true });
    const badFile = join(root, 'apps/nsh/src/lib/leaky.ts');
    writeFileSync(
      badFile,
      [
        'export const sortA = (xs: any[]) => xs.sort((a, b) => a.lastRunAt - b.lastRunAt);',
        'export const sortB = (xs: any[]) => xs.sort((a, b) => a.archivedAt - b.archivedAt);',
        'export const sortC = (xs: any[]) => xs.sort((a, b) => a.phaseAt - b.phaseAt);',
      ].join('\n'),
    );
    const result = checkRecencyOrder(root);
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(result.violations.length, 3);
    assert.equal(
      result.violations.every((v) => v.kind === 'ascending-recency-sort'),
      true,
    );

    writeFileSync(
      badFile,
      [
        '// chronological-asc: playback timeline renders earliest event first',
        'export const ok = (xs: any[]) => xs.sort((a, b) => a.phaseAt - b.phaseAt);',
      ].join('\n'),
    );
    assert.equal(checkRecencyOrder(root).ok, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gate fails when schedule-crud.ts regresses to asc(schedule.createdAt)', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/server/src/services/schedules'), { recursive: true });
    writeFileSync(
      join(root, 'apps/server/src/services/schedules/schedule-crud.ts'),
      'export const q = db.select().from(schedule).orderBy(asc(schedule.createdAt));\n',
    );
    const result = checkRecencyOrder(root);
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(
      result.violations.some((v) => v.kind === 'schedule-ascending-createdAt'),
      true,
    );
    assert.equal(
      result.violations.some((v) => v.kind === 'schedule-missing-desc-lastRunAt'),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gate fails when canonical surfaces omit the shared recency-order helper', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/server/src/services/tasks'), { recursive: true });
    mkdirSync(join(root, 'apps/nsh/src/store/app-store'), { recursive: true });
    writeFileSync(
      join(root, 'apps/server/src/services/tasks/todos.ts'),
      'export const listTodos = () => [];\n',
    );
    writeFileSync(
      join(root, 'apps/nsh/src/store/app-store/projects.ts'),
      'export const tasksBySection = () => [];\n',
    );
    const result = checkRecencyOrder(root);
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(
      result.violations.some(
        (v) =>
          v.kind === 'missing-ssot-import' && v.file === 'apps/server/src/services/tasks/todos.ts',
      ),
      true,
    );
    assert.equal(
      result.violations.some(
        (v) =>
          v.kind === 'missing-ssot-import' && v.file === 'apps/nsh/src/store/app-store/projects.ts',
      ),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('gate exits with code 2 when scanned file count falls below RECENCY_ORDER_MIN_FILES', () => {
  const result = checkRecencyOrder(undefined, { env: { RECENCY_ORDER_MIN_FILES: '99999' } });
  assert.equal(result.ok, false);
  assert.equal(result.code, 2);
  assert.match(result.message, /scope self-check failed/);
});

test('gate fails when apps/nsh/src/store/app-store/projects.ts omits sortArchivedTodosDesc', () => {
  const root = makeTempRepo();
  try {
    mkdirSync(join(root, 'apps/nsh/src/store/app-store'), { recursive: true });
    writeFileSync(
      join(root, 'apps/nsh/src/store/app-store/projects.ts'),
      [
        'import { sortTodosByRecencyDesc, sortTodosForQueue } from "../../lib/recency-order";',
        'export const f = (a: any[]) => [sortTodosByRecencyDesc(a), sortTodosForQueue(a)];',
      ].join('\n'),
    );
    const result = checkRecencyOrder(root);
    assert.equal(result.ok, false);
    assert.equal(result.code, 1);
    assert.equal(
      result.violations.some(
        (v) =>
          v.kind === 'missing-ssot-helper' &&
          v.file === 'apps/nsh/src/store/app-store/projects.ts' &&
          v.snippet.includes('sortArchivedTodosDesc'),
      ),
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
