import { chiefIdFormat } from '@cairn/shared';
import { afterEach, describe, expect, test, vi } from 'vitest';
import {
  agentBrowserScopeKey,
  BROWSER_ACTIVITY_IDLE_MS,
  beginAgentBrowserActivity,
  clearAgentBrowserActivity,
  pinAgentBrowserComputer,
  readAgentBrowserActivity,
} from '../src/services/agent-browser-computer.js';
import { bootServer, insertMachine, type TestServer } from './helpers.js';

function mulberry32(seed: number): () => number {
  let t = seed >>> 0;
  return () => {
    t = (t + 0x6d2b79f5) >>> 0;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

const servers: TestServer[] = [];
afterEach(() => {
  vi.useRealTimers();
  for (const s of servers.splice(0)) s.dispose();
});

describe('s114 agent-browser-computer activity lease lifecycle', () => {
  test('preserves active todoId, threadId, and title when an overlapping untagged call starts', () => {
    const s = bootServer({ authToken: 'tok-s114-overlap' });
    servers.push(s);
    const scopeKey = agentBrowserScopeKey(chiefIdFormat(s.user.id, s.team.id));

    const endTagged = beginAgentBrowserActivity({
      db: s.db,
      teamId: s.team.id,
      scopeKey,
      machineId: 'm1',
      title: 'Inspect pricing',
      todoId: 'todo_1',
      threadId: 'th_1',
    });

    const endUntagged = beginAgentBrowserActivity({
      db: s.db,
      teamId: s.team.id,
      scopeKey,
      machineId: 'm1',
      title: null,
      todoId: null,
      threadId: null,
    });

    const during = readAgentBrowserActivity(s.db, scopeKey, 'm1');
    expect(during).toMatchObject({
      inUse: true,
      title: 'Inspect pricing',
      todoId: 'todo_1',
      threadId: 'th_1',
    });

    endUntagged();
    endTagged();
    clearAgentBrowserActivity(s.db, scopeKey);
  });

  test('does not leak expired title onto a subsequent untitled call after idle window expires', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
    const s = bootServer({ authToken: 'tok-s114-leak' });
    servers.push(s);
    const scopeKey = agentBrowserScopeKey(chiefIdFormat(s.user.id, s.team.id));

    const endFirst = beginAgentBrowserActivity({
      db: s.db,
      teamId: s.team.id,
      scopeKey,
      machineId: 'm1',
      title: 'Inspect pricing',
      todoId: 'todo_1',
      threadId: 'th_1',
      idleMs: 1_000,
    });
    endFirst();

    vi.advanceTimersByTime(1_500);
    const settled = readAgentBrowserActivity(s.db, scopeKey, 'm1');
    expect(settled?.inUse).toBe(false);

    const endSecond = beginAgentBrowserActivity({
      db: s.db,
      teamId: s.team.id,
      scopeKey,
      machineId: 'm1',
      title: null,
      todoId: null,
      threadId: null,
      idleMs: 1_000,
    });

    const fresh = readAgentBrowserActivity(s.db, scopeKey, 'm1');
    expect(fresh).toMatchObject({
      inUse: true,
      title: null,
      todoId: null,
      threadId: null,
    });
    endSecond();
    clearAgentBrowserActivity(s.db, scopeKey);
  });

  test('pinAgentBrowserComputer cancels pending idle timer and evicts lease on machine switch', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-12T00:00:00Z'));
    const s = bootServer({ authToken: 'test-token' });
    servers.push(s);
    const baseTimers = vi.getTimerCount();
    const m1 = insertMachine(s, { name: 'runner-1' });
    const m2 = insertMachine(s, { name: 'runner-2' });
    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const scopeKey = agentBrowserScopeKey(chiefId);

    const published: unknown[] = [];
    const hub = {
      publish: (_teamId: string, factory: () => unknown) => {
        published.push(factory());
      },
    };

    pinAgentBrowserComputer(s.db, s.team.id, chiefId, m1, hub);
    const end = beginAgentBrowserActivity({
      db: s.db,
      hub,
      teamId: s.team.id,
      scopeKey,
      machineId: m1,
      title: 'Inspect pricing',
      todoId: 'todo_1',
      threadId: 'th_1',
    });
    end();
    expect(vi.getTimerCount()).toBe(baseTimers + 1);

    pinAgentBrowserComputer(s.db, s.team.id, chiefId, m2, hub);
    expect(vi.getTimerCount()).toBe(baseTimers);
    expect(readAgentBrowserActivity(s.db, scopeKey, m1)).toBeNull();
    expect(readAgentBrowserActivity(s.db, scopeKey, m2)).toBeNull();

    const afterSwitchCount = published.length;
    vi.advanceTimersByTime(BROWSER_ACTIVITY_IDLE_MS + 5_000);
    expect(published.length).toBe(afterSwitchCount);
  });

  test('satisfies BrowserActivityLifecycle TLA+ invariants across 50 deterministic PRNG trajectories', () => {
    vi.useFakeTimers();
    const prng = mulberry32(0x51142026);
    const s = bootServer({ authToken: 'tok-s114-tla' });
    servers.push(s);
    const baseTimers = vi.getTimerCount();
    const m1 = insertMachine(s, { name: 'tla-m1' });
    const m2 = insertMachine(s, { name: 'tla-m2' });
    const chiefId = chiefIdFormat(s.user.id, s.team.id);
    const scopeKey = agentBrowserScopeKey(chiefId);
    const hub = { publish: () => {} };

    for (let traj = 0; traj < 50; traj += 1) {
      let pinned = prng() < 0.5 ? m1 : m2;
      pinAgentBrowserComputer(s.db, s.team.id, chiefId, pinned, hub);
      clearAgentBrowserActivity(s.db, scopeKey, hub);
      let activeEnds: Array<() => void> = [];

      for (let step = 0; step < 30; step += 1) {
        const r = prng();
        if (r < 0.25 && activeEnds.length < 2) {
          activeEnds.push(
            beginAgentBrowserActivity({
              db: s.db,
              hub,
              teamId: s.team.id,
              scopeKey,
              machineId: pinned,
              title: 'Tagged',
              todoId: 'todo_x',
              threadId: 'th_x',
              idleMs: 1_000,
            }),
          );
        } else if (r < 0.5 && activeEnds.length < 2) {
          activeEnds.push(
            beginAgentBrowserActivity({
              db: s.db,
              hub,
              teamId: s.team.id,
              scopeKey,
              machineId: pinned,
              title: null,
              todoId: null,
              threadId: null,
              idleMs: 1_000,
            }),
          );
        } else if (r < 0.75 && activeEnds.length > 0) {
          activeEnds.pop()?.();
        } else if (r < 0.9) {
          vi.advanceTimersByTime(1_200);
        } else {
          pinned = pinned === m1 ? m2 : m1;
          pinAgentBrowserComputer(s.db, s.team.id, chiefId, pinned, hub);
          activeEnds = [];
        }

        const other = pinned === m1 ? m2 : m1;
        expect(readAgentBrowserActivity(s.db, scopeKey, other)).toBeNull();
        const cur = readAgentBrowserActivity(s.db, scopeKey, pinned);
        if (cur?.inUse) {
          expect(cur.title !== null).toBe(cur.todoId !== null);
        }
        if (cur === null || !cur.inUse) {
          expect(vi.getTimerCount()).toBe(baseTimers);
        }
      }
      clearAgentBrowserActivity(s.db, scopeKey, hub);
      expect(vi.getTimerCount()).toBe(baseTimers);
    }
  });
});
