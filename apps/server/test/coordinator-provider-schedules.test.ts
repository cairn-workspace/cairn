import { parseScheduleAt } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefMessage, type chiefThread, schedule } from '../src/db/schema.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { convertProviderSchedules } from '../src/services/providers/provider-schedule-conversion.js';
import { serverTimezone } from '../src/services/schedules/schedules.js';
import { bootServer, insertMachine, seedRoute, type TestServer } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function world() {
  const s = bootServer();
  disposables.push(() => s.dispose());
  insertMachine(s, { name: 'mac-runner' });
  seedRoute(s, 'coordinator', { provider: 'devin', modelId: 'm' });
  const chiefRow = ensureChief(s.svc, s.team.id);
  const threadRow = coordinatorThreadRow(s.svc, chiefRow);
  return { s, chiefRow, threadRow };
}

function deps(s: TestServer) {
  return { ...s.svc, box: s.secretBox, reposDir: s.reposDir, attachmentsDir: s.attachmentsDir };
}

function addStep(
  s: TestServer,
  threadRow: typeof chiefThread.$inferSelect,
  options: { claimedAt: number; runtime: 'devin' | 'pi' },
): {
  id: string;
  buildId: string;
  kind: 'chief';
  claimedAt: number;
  createdAt: number;
  scopeProjectId: string | null;
} {
  void s;
  return {
    id: `step-${Math.random().toString(36).slice(2)}`,
    buildId: threadRow.id,
    kind: 'chief',
    claimedAt: options.claimedAt,
    createdAt: options.claimedAt - 1_000,
    scopeProjectId: null,
  };
}

function addToolCall(
  s: TestServer,
  threadRow: typeof chiefThread.$inferSelect,
  name: string,
  args: unknown,
  createdAt: number,
  isError = false,
): void {
  s.db
    .insert(chiefMessage)
    .values({
      id: `call-${Math.random().toString(36).slice(2)}`,
      threadId: threadRow.id,
      role: 'assistant',
      content: {
        kind: 'toolcall',
        call: { id: `tc-${Math.random().toString(36).slice(2)}`, name, arguments: args, isError },
      },
      createdAt,
    })
    .run();
}

function schedulesOf(s: TestServer, threadId: string) {
  return s.db.select().from(schedule).where(eq(schedule.chiefThreadId, threadId)).all();
}

function notices(s: TestServer, threadId: string) {
  return s.db
    .select()
    .from(chiefMessage)
    .where(and(eq(chiefMessage.threadId, threadId), eq(chiefMessage.role, 'system')))
    .all()
    .map((row) => String(row.content));
}

describe('provider scheduler conversion', () => {
  test('a devin one-shot reminder becomes a Cairn schedule and a visible notice', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '喝水',
        query: '提醒我明天上午九点喝水',
        schedule_type: 'at',
        schedule: '2099-01-01 09:00',
      },
      claimedAt + 10,
    );

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    const created = schedulesOf(s, threadRow.id);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      kind: 'once',
      prompt: '提醒我明天上午九点喝水',
      at: parseScheduleAt('2099-01-01 09:00', claimedAt, serverTimezone()),
    });
    expect(notices(s, threadRow.id).join('\n')).toContain('已在 Cairn 重新创建同名定时任务');
  });

  test('a devin cron schedule keeps the cron expression', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '工作日简报',
        query: '每个工作日早上九点发简报',
        schedule_type: 'cron',
        schedule: '0 9 * * 1-5',
      },
      claimedAt + 10,
    );

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    const created = schedulesOf(s, threadRow.id);
    expect(created).toMatchObject([
      { kind: 'cron', cron: '0 9 * * 1-5', prompt: '每个工作日早上九点发简报' },
    ]);
    const nextRunAt = created[0]?.nextRunAt ?? null;
    expect(nextRunAt).not.toBeNull();
    if (nextRunAt !== null) {
      expect(notices(s, threadRow.id).join('\n')).toContain(new Date(nextRunAt).toISOString());
    }
  });

  test('an unreadable vendor time creates no schedule and asks the user to set one', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      { title: '看月亮', query: '满月的时候提醒我', schedule: 'when the moon is full' },
      claimedAt + 10,
    );
    addToolCall(s, threadRow, 'create_cron_job', null, claimedAt + 20);
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      { title: 123, query: '数字标题', schedule: 'invalid' },
      claimedAt + 30,
    );

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    const joined = notices(s, threadRow.id).join('\n');
    expect(joined).toContain('没有自动重建');
    expect(joined).toContain('看月亮');
    expect(joined).not.toContain('123');
  });

  test('a list call is reported but never converted', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(s, threadRow, 'list_cron_jobs', {}, claimedAt + 10);

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    expect(notices(s, threadRow.id).join('\n')).toContain('不会读取或修改它');
  });

  test('tool calls from an earlier turn are not converted', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      { query: '很久以前的提醒', schedule_type: 'at', schedule: '2099-01-01 09:00' },
      claimedAt - 5_000,
    );

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
  });

  test('a Cairn schedule created in the same turn is not duplicated', () => {
    const { s, threadRow } = world();
    const claimedAt = Date.UTC(2026, 10, 29, 1, 44, 0);
    const row = addStep(s, threadRow, { claimedAt, runtime: 'devin' });
    addToolCall(
      s,
      threadRow,
      'automations',
      {
        action: 'create',
        target: { kind: 'chief' },
        trigger: { kind: 'daily', at: '09:00', tz: 'Asia/Shanghai' },
        prompt: '提醒我明天上午九点喝水',
      },
      claimedAt + 5,
    );
    addToolCall(
      s,
      threadRow,
      'create_cron_job',
      {
        title: '喝水',
        query: '提醒我明天上午九点喝水',
        schedule_type: 'at',
        schedule: '2099-01-01 09:00',
      },
      claimedAt + 10,
    );

    convertProviderSchedules(deps(s), row, 'devin', claimedAt);

    expect(schedulesOf(s, threadRow.id)).toHaveLength(0);
    expect(notices(s, threadRow.id).join('\n')).toContain('请到Devin里删除原来的任务');
  });
});
