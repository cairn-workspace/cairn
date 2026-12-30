import { describe, expect, it } from 'vitest';
import { globalCoordinatorThread } from '../src/protocol/coordinator-thread.js';

const thread = (id: string, title: string, createdAt: number, projectId: string | null = null) => ({
  id,
  title,
  createdAt,
  projectId,
  chiefId: 'chief-u-t',
  userId: 'u',
  teamId: 't',
  updatedAt: createdAt,
  lastTurnAt: null,
  session: { runtime: 'pi' as const, id: '', openedAt: createdAt },
  pendingSessionResumeAt: null,
  toolDefHashes: {},
  toolResultHashes: {},
  activeRun: null,
});

describe('globalCoordinatorThread', () => {
  it('stays on the oldest plain conversation when an orchestration or project thread is more recent', () => {
    const global = thread('chief-global', 'Plan the week', 1);
    const orchestration = {
      ...thread('chief-orch', 'Fix login flow', 9),
      orchestration: { todoId: 't1', state: 'running' as const, error: null },
    };
    const legacyOrch = thread('chief-orch-legacy', '开始任务 #42', 10);
    const project = thread('chief-project', 'Fold turns', 8, 'proj-1');
    expect(globalCoordinatorThread([orchestration, legacyOrch, project, global])?.id).toBe(
      'chief-global',
    );
  });

  it('passes over older orchestration threads, by their run or by their legacy title', () => {
    const orchestration = {
      ...thread('chief-orch', 'Fix login flow', 1),
      orchestration: { todoId: 't1', state: 'running' as const, error: null },
    };
    const legacyOrch = thread('chief-orch-legacy', '开始任务 #42', 2);
    const global = thread('chief-global', 'Plan the week', 3);
    expect(globalCoordinatorThread([orchestration, global])?.id).toBe('chief-global');
    expect(globalCoordinatorThread([legacyOrch, global])?.id).toBe('chief-global');
  });

  it('falls back to the oldest thread when only orchestration threads exist, and to none when empty', () => {
    expect(
      globalCoordinatorThread([thread('b', '开始任务 #2', 5), thread('a', '开始任务 #1', 3)])?.id,
    ).toBe('a');
    expect(globalCoordinatorThread([])).toBeNull();
  });

  it('keeps the main Coordinator thread over leaked background side threads even when it carries failed orchestration', () => {
    const main = {
      ...thread('chief-main', 'Coordinator', 1),
      orchestration: { todoId: 'todo-295', state: 'failed' as const, error: null },
    };
    const bg = thread('chief-background-chief-u-t-scope', 'Background summaries', 2);
    expect(globalCoordinatorThread([bg, main])?.id).toBe('chief-main');
    expect(globalCoordinatorThread([bg])).toBeNull();
  });

  it('never takes a project channel for the main conversation', () => {
    expect(globalCoordinatorThread([thread('chief-cairn', 'cairn', 1, 'proj-1')])).toBeNull();
  });
});
