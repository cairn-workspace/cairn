import { afterEach, describe, expect, test } from 'vitest';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  beginTurnOwnerNotifications,
  drainTurnOwnerNotifications,
  recordTurnOwnerNotification,
} from '../src/services/coordinator/notify-owner.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { formatCoordinatorWakeSnapshot } from '../src/services/schedules/wake-state-snapshot.js';
import { bootServer } from './helpers.js';

describe('notify_owner explicit tool contract (#7495 PR 3)', () => {
  const disposables: Array<() => void> = [];

  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('notify_owner MCP tool validates non-empty message and deduplicates dedupeKey', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const threadId = 'chief-notify-tool';
    beginTurnOwnerNotifications(s.db, threadId);
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      user: s.user,
      hub: s.hub,
      convHub: s.convHub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-notify-test',
      threadId,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const notifyTool = tools.find((t) => t.name === 'notify_owner');
    expect(notifyTool).toBeDefined();

    await expect(notifyTool?.invoke({ message: '   ' })).rejects.toThrow(/non-empty/i);
    expect(
      await notifyTool?.invoke({ message: 'CI failed on main', dedupeKey: 'ci-main-42' }),
    ).toEqual({ ok: true, delivered: true, deduplicated: false, dedupeKey: 'ci-main-42' });
    expect(
      await notifyTool?.invoke({ message: 'CI failed again', dedupeKey: 'ci-main-42' }),
    ).toEqual({ ok: true, delivered: false, deduplicated: true, dedupeKey: 'ci-main-42' });
    expect(drainTurnOwnerNotifications(s.db, threadId)).toEqual(['CI failed on main']);
    expect(drainTurnOwnerNotifications(s.db, threadId)).toEqual([]);
  });

  test('recordTurnOwnerNotification expires dedupeKey after TTL and allows re-delivery', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const t0 = 1_700_000_000_000;
    beginTurnOwnerNotifications(s.db, 'thread-ttl');
    expect(
      recordTurnOwnerNotification({
        db: s.db,
        teamId: 'team-1',
        threadId: 'thread-ttl',
        message: 'First alert',
        dedupeKey: 'k1',
        now: t0,
      }).delivered,
    ).toBe(true);
    expect(
      recordTurnOwnerNotification({
        db: s.db,
        teamId: 'team-1',
        threadId: 'thread-ttl',
        message: 'Second alert inside TTL',
        dedupeKey: 'k1',
        now: t0 + 1000,
      }).deduplicated,
    ).toBe(true);
    expect(
      recordTurnOwnerNotification({
        db: s.db,
        teamId: 'team-1',
        threadId: 'thread-ttl',
        message: 'Third alert after TTL',
        dedupeKey: 'k1',
        now: t0 + 25 * 60 * 60_000,
      }).delivered,
    ).toBe(true);
    expect(drainTurnOwnerNotifications(s.db, 'thread-ttl')).toEqual([
      'First alert',
      'Third alert after TTL',
    ]);
  });

  test('formatCoordinatorWakeSnapshot states default-silent notify_owner contract', () => {
    const text = formatCoordinatorWakeSnapshot({
      digest: 'abcdef0123456789',
      tasks: [],
      machines: [],
    });
    expect(text).toContain('notify_owner');
    expect(text).toContain('silent by default');
  });
});
