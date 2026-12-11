import { describe, expect, test } from 'vitest';
import { machineStreamEventSchema } from '../src/index.js';

describe('OAR worker control machine wire events', () => {
  test('abort and dispose frames parse with session, epoch, and optional reason', () => {
    for (const type of ['oar.worker.abort', 'oar.worker.dispose'] as const) {
      expect(
        machineStreamEventSchema.parse({
          type,
          sessionId: 'session-1',
          runEpoch: 1,
        }),
      ).toEqual({ type, sessionId: 'session-1', runEpoch: 1 });
      expect(
        machineStreamEventSchema.parse({
          type,
          sessionId: 'session-1',
          runEpoch: 1,
          reason: 'owner pressed stop',
        }),
      ).toEqual({
        type,
        sessionId: 'session-1',
        runEpoch: 1,
        reason: 'owner pressed stop',
      });
    }
  });

  test('stopTask parses only when it carries the background task id', () => {
    expect(
      machineStreamEventSchema.parse({
        type: 'oar.worker.stopTask',
        sessionId: 'session-1',
        runEpoch: 1,
        taskId: 'task-1',
      }),
    ).toEqual({
      type: 'oar.worker.stopTask',
      sessionId: 'session-1',
      runEpoch: 1,
      taskId: 'task-1',
    });
    expect(
      machineStreamEventSchema.safeParse({
        type: 'oar.worker.stopTask',
        sessionId: 'session-1',
        runEpoch: 1,
      }).success,
    ).toBe(false);
  });
});
