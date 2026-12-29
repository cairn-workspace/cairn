import { type ChiefThread, isChiefSideThreadId } from './chief.js';

function isOrchestrationThread(thread: ChiefThread): boolean {
  return thread.orchestration != null || /^开始任务 #\d+$/.test(thread.title);
}

export function globalCoordinatorThread(threads: readonly ChiefThread[]): ChiefThread | null {
  const globalPool = threads.filter(
    (thread) => thread.projectId == null && !isChiefSideThreadId(thread.id),
  );
  const conversations = globalPool.filter((thread) => !isOrchestrationThread(thread));
  const pool = conversations.length > 0 ? conversations : globalPool;
  return pool.reduce<ChiefThread | null>(
    (oldest, thread) => (oldest === null || thread.createdAt < oldest.createdAt ? thread : oldest),
    null,
  );
}
