import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as todoSync from '../src/services/oar/oar-worker-todo-sync.js';
import * as todoSyncState from '../src/services/oar/worker-todo-sync-state.js';

const oarDir = resolve(import.meta.dirname, '../src/services/oar');

function countLines(filePath: string): number {
  const text = readFileSync(filePath, 'utf8');
  if (text === '') return 0;
  const breaks = text.split('\n').length - 1;
  return text.endsWith('\n') ? breaks : breaks + 1;
}

describe('oar-worker-todo-sync split contract (#6218)', () => {
  test('keeps oar-worker-todo-sync.ts as a thin facade and bounds each sub-module', () => {
    expect(countLines(join(oarDir, 'oar-worker-todo-sync.ts'))).toBeLessThanOrEqual(80);
    const subModules = [
      'worker-todo-sync-state.ts',
      'worker-todo-sync-deliverables.ts',
      'worker-todo-sync-prompts.ts',
      'worker-todo-sync-lifecycle.ts',
    ];
    for (const file of subModules) {
      expect(countLines(join(oarDir, file)), file).toBeLessThanOrEqual(550);
    }
  });

  test('preserves all public runtime exports on oar-worker-todo-sync.ts and state helpers', () => {
    const facadeExports = [
      'reconcileLandedWaitingMergeTodos',
      'todoPhaseForWorkerSessionStatus',
      'workerTurnNeedsOwner',
      'wakeThreadOf',
      'surfaceWorkerSessionAttachments',
      'parkOarWorkerTodoForQuestion',
      'notifyCoordinatorOfStoppedWorker',
      'settleOarWorkerTodoStopped',
      'syncOarWorkerTodoStatus',
      'reconcileOpeningWorkerSessions',
    ] as const;
    for (const key of facadeExports) {
      expect(key in todoSync, `missing facade export: ${key}`).toBe(true);
    }
    const stateExports = [
      'OAR_WORKER_RESULT_MAX_CHARS',
      'gitReceiptHasChanges',
      'receiptLandedOnBase',
      'hasUnmergedRepoChanges',
    ] as const;
    for (const key of stateExports) {
      expect(key in todoSyncState, `missing state export: ${key}`).toBe(true);
    }
  });
});
