import { describe, expect, it } from 'vitest';
import {
  assertNoServerFilesystemPathInRemoteDispatch,
  findForbiddenServerPathEnvKey,
  machineOarWorkerEventSchema,
  machineOarWorkerInputEventSchema,
  oarWorkerWorkspaceSchema,
} from '../src/protocol/machine-wire-oar.js';

describe('machine-wire-oar', () => {
  it('detects forbidden server path env keys and rejects server root leaks', () => {
    expect(findForbiddenServerPathEnvKey(undefined)).toBeNull();
    expect(findForbiddenServerPathEnvKey({ NORMAL: '1' })).toBeNull();
    expect(findForbiddenServerPathEnvKey({ PI_CODING_AGENT_DIR: '/srv/pi' })).toBe(
      'PI_CODING_AGENT_DIR',
    );
    const leaked = machineOarWorkerEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'sess_123456',
      runtime: 'codex',
      prompt: 'hi',
      runEpoch: 1,
      env: { DATA_DIR: '/srv/cairn/work' },
    });
    expect(() =>
      assertNoServerFilesystemPathInRemoteDispatch(leaked, ['/srv/cairn///', '///']),
    ).toThrow(/\/srv\/cairn/);
    const clean = machineOarWorkerEventSchema.parse({
      type: 'oar.worker',
      sessionId: 'sess_123456',
      runtime: 'codex',
      prompt: 'hi',
      runEpoch: 1,
      env: { DATA_DIR: '/home/runner/repo' },
    });
    expect(() => assertNoServerFilesystemPathInRemoteDispatch(clean, ['/srv/cairn'])).not.toThrow();
  });

  it('validates local and github OAR worker workspaces', () => {
    expect(
      oarWorkerWorkspaceSchema.parse({
        repoKind: 'local',
        projectId: 'proj_123456',
        localPath: '/tmp/repo',
      }).repoKind,
    ).toBe('local');
    expect(
      oarWorkerWorkspaceSchema.parse({
        repoKind: 'github',
        projectId: 'proj_123456',
        cloneUrl: 'https://github.com/org/repo.git',
      }).repoKind,
    ).toBe('github');
  });

  it('preserves optional origin on machineOarWorkerInputEventSchema', () => {
    const coordinator = machineOarWorkerInputEventSchema.parse({
      type: 'oar.worker.input',
      sessionId: 'sess_123456',
      runEpoch: 1,
      text: 'please fix',
      clientMessageId: 'custom-id-1',
      origin: { kind: 'user', source: 'coordinator' },
    });
    expect(coordinator.origin).toEqual({ kind: 'user', source: 'coordinator' });

    const owner = machineOarWorkerInputEventSchema.parse({
      type: 'oar.worker.input',
      sessionId: 'sess_123456',
      runEpoch: 1,
      text: 'direct reply',
      origin: { kind: 'user', source: 'owner' },
    });
    expect(owner.origin).toEqual({ kind: 'user', source: 'owner' });

    const schedule = machineOarWorkerInputEventSchema.parse({
      type: 'oar.worker.input',
      sessionId: 'sess_123456',
      runEpoch: 1,
      text: 'nightly run',
      origin: { kind: 'automation', source: 'schedule' },
    });
    expect(schedule.origin).toEqual({ kind: 'automation', source: 'schedule' });
  });
});
