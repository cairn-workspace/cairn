import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage } from '../src/db/schema.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import * as taskListMod from '../src/services/coordinator/coordinator-task-list.js';
import * as threadSearchMod from '../src/services/coordinator/thread-search-index.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

const SERVER_SRC = join(import.meta.dirname, '..', 'src');

describe('Issue #8186 server consolidation invariants', () => {
  test('retires Pre-OAR step-groups/quota.ts stub and removes its import from agent-turn-kernel.ts', () => {
    expect(existsSync(join(SERVER_SRC, 'services/step-groups/quota.ts'))).toBe(false);
    const kernel = readFileSync(join(SERVER_SRC, 'services/oar/agent-turn-kernel.ts'), 'utf8');
    expect(kernel).not.toContain('step-groups/quota');
  });

  test('retires duplicate listTeamMachines export from coordinator-task-list.ts', () => {
    expect('listTeamMachines' in taskListMod).toBe(false);
    expect(typeof (taskListMod as Record<string, unknown>).listCoordinatorTaskMachines).toBe(
      'function',
    );
  });

  test('consolidates searchCoordinatorHistory into thread-search-index.ts with CJK FTS5 parity', () => {
    expect(existsSync(join(SERVER_SRC, 'services/coordinator/coordinator-history-search.ts'))).toBe(
      false,
    );
    const searchFn = (threadSearchMod as Record<string, unknown>).searchCoordinatorHistory as
      | ((
          db: unknown,
          input: { teamId: string; threadId?: string | null; query: string; limit?: number },
        ) => { summary: string; hits: Array<{ text: string; sameThread: boolean }> })
      | undefined;
    expect(typeof searchFn).toBe('function');
    if (searchFn === undefined) return;

    const s = bootServer();
    disposables.push(() => s.dispose());
    const deps = {
      db: s.db,
      hub: s.hub,
      machineHub: s.machineHub,
      convHub: s.convHub,
      user: s.user,
    };
    const threadId = coordinatorThreadRow(deps, ensureChief(deps, s.team.id)).id;
    s.db
      .insert(chiefMessage)
      .values([
        {
          id: 'cjk-1',
          threadId,
          role: 'user',
          content: [{ type: 'text', text: '发版窗口定在每周四晚上 10 点' }],
          createdAt: Date.now() - 10_000,
        },
        {
          id: 'cjk-2',
          threadId,
          role: 'user',
          content: [{ type: 'text', text: '周四去爬山放松一下' }],
          createdAt: Date.now() - 5_000,
        },
      ])
      .run();

    const result = searchFn(s.db, {
      teamId: s.team.id,
      threadId,
      query: '发版窗口 周四',
    });
    expect(result.hits).toHaveLength(2);
    expect(result.hits[0]?.text).toContain('发版窗口');
    expect(result.hits[0]?.sameThread).toBe(true);
  });
});
