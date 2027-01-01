import { describe, expect, it } from 'vitest';
import { RETRY_PARKED_MARK } from '../src/protocol/task-failure.js';
import {
  LocalRepoUnreachableError,
  READONLY_EXPORT_MARKER,
  REMOTE_BRANCH_DIVERGED,
  ReadOnlyWorkspaceError,
  RemoteBranchDivergedError,
} from '../src/tools/git-ops.js';

describe('git-ops errors and constants', () => {
  it('constructs RemoteBranchDivergedError with parked marker and branch name', () => {
    const err = new RemoteBranchDivergedError('feat/demo');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('RemoteBranchDivergedError');
    expect(err.message).toContain(RETRY_PARKED_MARK);
    expect(err.message).toContain(REMOTE_BRANCH_DIVERGED);
    expect(err.message).toContain('feat/demo');
  });

  it('constructs LocalRepoUnreachableError with repoPath and reason', () => {
    const err = new LocalRepoUnreachableError('/tmp/missing-repo', 'not_git');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('LocalRepoUnreachableError');
    expect(err.repoPath).toBe('/tmp/missing-repo');
    expect(err.reason).toBe('not_git');
    expect(err.message).toBe('local repo unreachable: /tmp/missing-repo (not_git)');
  });

  it('constructs ReadOnlyWorkspaceError and exports readonly marker', () => {
    expect(READONLY_EXPORT_MARKER).toBe('.cairn-readonly-export');
    const err = new ReadOnlyWorkspaceError('/tmp/readonly-wt');
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('ReadOnlyWorkspaceError');
    expect(err.message).toBe('readonly workspace rejects git writes: /tmp/readonly-wt');
  });
});
