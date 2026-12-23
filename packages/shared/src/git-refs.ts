export const TASK_BRANCH_PREFIX = 'cairn/task-';

export function taskBranch(sessionId: string): string {
  return `${TASK_BRANCH_PREFIX}${sessionId}`;
}

export const PUBLISHED_BRANCH_REF_PREFIX = 'refs/cairn/published/';

export function publishedBranchRef(branch: string): string {
  return `${PUBLISHED_BRANCH_REF_PREFIX}${branch}`;
}

export const LOCAL_MERGE_REF_PREFIX = 'refs/cairn/local-merges/';

export function localMergeRef(id: string): string {
  return `${LOCAL_MERGE_REF_PREFIX}${id}`;
}

export const SHIP_OBJECTS_REF_PREFIX = 'refs/cairn/ship-objects/';

export function shipObjectsRef(shipId: string): string {
  return `${SHIP_OBJECTS_REF_PREFIX}${shipId}`;
}

export const PUSH_CHECK_REF_PREFIX = 'refs/cairn/push-check/';

export function pushCheckRef(proofId: string): string {
  return `${PUSH_CHECK_REF_PREFIX}${proofId}`;
}
