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

  test('oar.worker accepts local or github workspace without cwd, accepts neither, and rejects invalid workspace shapes', () => {
    const withLocalWorkspace = {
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
    expect(machineStreamEventSchema.parse(withLocalWorkspace)).toEqual(withLocalWorkspace);

    const withGithubWorkspace = {
      type: 'oar.worker',
      sessionId: 'session-gh-1',
      runtime: 'pi',
      prompt: 'Implement webhook support',
      workspace: {
        repoKind: 'github',
        projectId: 'proj-gh-1',
        cloneUrl: 'https://github.com/acme/demo.git',
        baseBranch: null,
      },
      runEpoch: 1,
      clientMessageId: 'cm-ws-gh-1',
    };
    expect(machineStreamEventSchema.parse(withGithubWorkspace)).toEqual(withGithubWorkspace);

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
        prompt: 'Github workspace missing cloneUrl',
        workspace: {
          repoKind: 'github',
          projectId: 'proj-1',
          localPath: '/repos/demo',
          baseBranch: 'main',
        },
        runEpoch: 1,
        clientMessageId: 'cm-ws-bad-gh',
      }).success,
    ).toBe(false);

    expect(
      machineStreamEventSchema.safeParse({
        type: 'oar.worker',
        sessionId: 'session-4',
        runtime: 'antigravity',
        prompt: 'Unsupported hosted repoKind',
        workspace: {
          repoKind: 'hosted',
          projectId: 'proj-1',
          cloneUrl: 'https://cairn.local/git/team/demo.git',
          baseBranch: 'main',
        },
        runEpoch: 1,
        clientMessageId: 'cm-ws-hosted',
      }).success,
    ).toBe(false);
  });
});
