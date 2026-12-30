import { describe, expect, test } from 'vitest';
import {
  normalizeOarInstallProgress,
  RuntimeInstallProgressTracker,
} from '../src/engine/machine-oar-runner/install-progress.js';

describe('RuntimeInstallProgressTracker (#6839)', () => {
  test('throttles ~2/sec, clears on completed, keeps failed, injects installing runtime', () => {
    let now = 1_000;
    const emitted: number[] = [];
    const tracker = new RuntimeInstallProgressTracker({
      now: () => now,
      throttleMs: 500,
      onChange: () => emitted.push(now),
    });

    tracker.record('codex', { stageIndex: 0, totalStages: 2, step: 'download', phase: 'started' });
    expect(emitted).toEqual([1_000]);

    now = 1_200;
    tracker.record('codex', {
      stageIndex: 0,
      totalStages: 2,
      step: 'download',
      phase: 'progress',
      completed: 25,
      total: 100,
      unit: 'percent',
    });
    expect(emitted).toEqual([1_000]);

    now = 1_550;
    tracker.record('codex', {
      stageIndex: 0,
      totalStages: 2,
      step: 'download',
      phase: 'progress',
      completed: 60,
      total: 100,
      unit: 'percent',
    });
    expect(emitted).toEqual([1_000, 1_550]);

    const merged = tracker.mergeIntoRuntimes([]);
    expect(merged).toHaveLength(1);
    expect(merged[0]?.runtime).toBe('codex');
    expect(merged[0]?.installState).toBe('not_found');
    expect(merged[0]?.progress?.completed).toBe(60);

    now = 1_600;
    tracker.record('codex', {
      stageIndex: 1,
      totalStages: 2,
      step: 'verify',
      phase: 'failed',
      message: 'Checksum mismatch',
    });
    expect(emitted).toEqual([1_000, 1_550, 1_600]);
    expect(tracker.mergeIntoRuntimes([])[0]?.progress?.message).toBe('Checksum mismatch');

    now = 1_700;
    tracker.record('codex', { stageIndex: 1, totalStages: 2, step: 'verify', phase: 'completed' });
    expect(emitted).toEqual([1_000, 1_550, 1_600, 1_700]);
    expect(tracker.mergeIntoRuntimes([])).toEqual([]);
  });

  test('normalizeOarInstallProgress handles structured step objects and rejects invalid phases', () => {
    expect(normalizeOarInstallProgress({ phase: 'bogus' })).toBeNull();
    expect(
      normalizeOarInstallProgress({
        stageIndex: 0,
        totalStages: 2,
        step: { kind: 'download' },
        phase: 'progress',
        completed: 10,
        total: 100,
        unit: 'bytes',
      }),
    ).toEqual({
      stageIndex: 0,
      totalStages: 2,
      step: 'download',
      phase: 'progress',
      completed: 10,
      total: 100,
      unit: 'bytes',
    });
  });
});
