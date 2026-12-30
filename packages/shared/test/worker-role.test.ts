import { describe, expect, it } from 'vitest';
import { WORKER_ROLE_PROFILE } from '../src/roles/worker.js';

describe('WORKER_ROLE_PROFILE', () => {
  it('defines a frozen workspace-exec worker role profile', () => {
    expect(Object.isFrozen(WORKER_ROLE_PROFILE)).toBe(true);
    expect(Object.isFrozen(WORKER_ROLE_PROFILE.allowedTrustTiers)).toBe(true);
    expect(WORKER_ROLE_PROFILE.role).toBe('worker');
    expect(WORKER_ROLE_PROFILE.label).toBe('Worker');
    expect(WORKER_ROLE_PROFILE.canWriteWorkspace).toBe(true);
    expect(WORKER_ROLE_PROFILE.canDispatchTasks).toBe(false);
    expect(WORKER_ROLE_PROFILE.canAskOwner).toBe(true);
    expect(WORKER_ROLE_PROFILE.canMutateDurableState).toBe(false);
    expect(WORKER_ROLE_PROFILE.allowedTrustTiers).toEqual([
      'read_only',
      'owner_interaction',
      'workspace_exec',
    ]);
    expect(WORKER_ROLE_PROFILE.maxTurns).toBeNull();
  });
});
