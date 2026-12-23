import { describe, expect, it } from 'vitest';
import {
  assertNoServerFilesystemPathInRemoteDispatch,
  findForbiddenServerPathEnvKey,
  machineOarWorkerEventSchema,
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
});
