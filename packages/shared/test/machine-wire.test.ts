import { describe, expect, test } from 'vitest';
import { machineStreamEventSchema, oarWorkerDispatchRequestSchema } from '../src/index.js';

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

  test('oar.worker accepts workspace without cwd, accepts neither, and rejects non-local workspace repoKind', () => {
    const withWorkspace = {
      type: 'oar.worker',
      sessionId: 'session-1',
      runtime: 'antigravity',
      prompt: 'Fix the failing test',
      workspace: {
        repoKind: 'local',
        projectId: 'proj-1',
        localPath: '/repos/demo',
        baseBranch: 'main',
      },
      runEpoch: 1,
      clientMessageId: 'cm-ws-1',
    };
    expect(machineStreamEventSchema.parse(withWorkspace)).toEqual(withWorkspace);

    const withNeither = {
      type: 'oar.worker',
      sessionId: 'session-2',
      runtime: 'antigravity',
      prompt: 'Answer a general question',
      runEpoch: 1,
      clientMessageId: 'cm-ws-2',
    };
    expect(machineStreamEventSchema.parse(withNeither)).toEqual(withNeither);

    const parsedWithCallerDirectory = machineStreamEventSchema.parse({
      ...withNeither,
      cwd: '/tmp/caller-controlled',
    });
    expect('cwd' in parsedWithCallerDirectory).toBe(false);
    expect('cwd' in oarWorkerDispatchRequestSchema.shape).toBe(false);

    expect(
      machineStreamEventSchema.safeParse({
        type: 'oar.worker',
        sessionId: 'session-3',
        runtime: 'antigravity',
        prompt: 'Bad repoKind',
        workspace: {
          repoKind: 'github',
          projectId: 'proj-1',
          localPath: '/repos/demo',
          baseBranch: 'main',
        },
        runEpoch: 1,
      }).success,
    ).toBe(false);
  });
});
