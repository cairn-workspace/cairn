import { describe, expect, it } from 'vitest';
import {
  BACKGROUND_TASK_TEXT_MAX,
  backgroundTaskMessageId,
  backgroundTaskMessagePrefix,
  backgroundTaskSchema,
  backgroundTaskStatusSchema,
} from '../src/protocol/background-task.js';

describe('background-task', () => {
  it('formats background task message prefixes and IDs deterministically', () => {
    expect(BACKGROUND_TASK_TEXT_MAX).toBe(2000);
    expect(backgroundTaskMessagePrefix('step-42')).toBe('bg-step-42-');
    expect(backgroundTaskMessageId('step-42', 'task-7')).toBe('bg-step-42-task-7');
  });

  it('validates backgroundTaskStatusSchema and backgroundTaskSchema bounds', () => {
    for (const status of ['running', 'done', 'failed', 'stopped', 'orphaned']) {
      expect(backgroundTaskStatusSchema.parse(status)).toBe(status);
    }
    expect(backgroundTaskStatusSchema.safeParse('queued').success).toBe(false);

    const maxText = 'x'.repeat(BACKGROUND_TASK_TEXT_MAX);
    expect(
      backgroundTaskSchema.parse({
        taskId: 't'.repeat(200),
        toolCallId: 'c'.repeat(200),
        type: 'agent',
        description: maxText,
        prompt: maxText,
        status: 'done',
        startedAt: 0,
        endedAt: 100,
        toolUses: 3,
        tokens: 500,
        summary: maxText,
      }),
    ).toMatchObject({ type: 'agent', status: 'done', toolUses: 3 });

    expect(
      backgroundTaskSchema.parse({
        taskId: 'shell-1',
        type: 'shell',
        description: 'Run tests',
        status: 'running',
        startedAt: 1_700_000_000_000,
      }),
    ).toMatchObject({ taskId: 'shell-1', type: 'shell' });

    const base = {
      taskId: 't-1',
      type: 'agent',
      description: 'desc',
      status: 'running',
      startedAt: 1,
    };
    for (const invalid of [
      { ...base, taskId: '' },
      { ...base, taskId: 't'.repeat(201) },
      { ...base, toolCallId: 'c'.repeat(201) },
      { ...base, type: 'cron' },
      { ...base, description: 'x'.repeat(BACKGROUND_TASK_TEXT_MAX + 1) },
      { ...base, prompt: 'x'.repeat(BACKGROUND_TASK_TEXT_MAX + 1) },
      { ...base, summary: 'x'.repeat(BACKGROUND_TASK_TEXT_MAX + 1) },
      { ...base, startedAt: -1 },
      { ...base, endedAt: -1 },
      { ...base, toolUses: -1 },
      { ...base, tokens: 1.5 },
    ]) {
      expect(backgroundTaskSchema.safeParse(invalid).success).toBe(false);
    }
  });
});
