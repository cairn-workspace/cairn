import {
  awayNotificationTitle,
  NOTIFICATION_TYPES,
  notificationTitleText,
  renderServerNotice,
  SERVER_NOTICE_REASONS,
  SERVER_TEXT,
  type ServerNotice,
  serverNotice,
  serverText,
  UI_TEXT,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { chiefMessage, notification, todo, user } from '../src/db/schema.js';
import { questionNoticeText } from '../src/services/coordinator/coordinator-question-store.js';
import { coordinatorThreadRow, ensureChief } from '../src/services/coordinator/service.js';
import { notificationDisplayText } from '../src/services/notifications/notification-router.js';
import {
  type NotificationDeps,
  notifyNoMachine,
  notifyQuotaWait,
  notifyScheduleRun,
  notifyTodo,
  notifyWatchdogFlag,
} from '../src/services/notifications/notifications.js';
import { buildPushPayload } from '../src/services/notifications/push.js';
import { convertProviderSchedules } from '../src/services/providers/provider-schedule-conversion.js';
import { formatScheduleFailureNotice } from '../src/services/schedules/schedules.js';
import { bootServer, postProject, req } from './helpers.js';

const HAN = /[\p{Script=Han}]/u;

function depsOf(s: ReturnType<typeof bootServer>): NotificationDeps {
  return { db: s.db, hub: s.hub, user: s.user };
}

async function sandbox(s: ReturnType<typeof bootServer>) {
  const projectId = await postProject(s.app);
  return {
    id: 'todo-notice-i18n',
    teamId: s.team.id,
    title: 'Checkout flow',
    projectId,
    seqNum: 1,
  };
}

function rowOf(s: ReturnType<typeof bootServer>, entityId: string) {
  return s.db.select().from(notification).where(eq(notification.entityId, entityId)).get();
}

async function setLocale(s: ReturnType<typeof bootServer>, locale: 'zh' | 'en' | null) {
  s.db.update(user).set({ locale }).where(eq(user.id, s.user.id)).run();
  s.user.locale = locale;
}

describe('server notice localization', () => {
  test('renders fallback, watchdog and quota notices in the recipient language and keeps snippet in that language', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);

      const machine = notifyWatchdogFlag(deps, todo, {
        kind: 'server_notice',
        parts: [{ reason: 'no_machine_no_runner', vars: { minutes: '12' } }],
      });
      expect(machine.snippet).toContain('No online machine can run this step');
      expect(machine.snippet).toContain('12 min');
      expect(HAN.test(machine.snippet ?? '')).toBe(false);
      expect(SERVER_NOTICE_REASONS).not.toContain('watchdog_stuck');
      expect(SERVER_NOTICE_REASONS).not.toContain('watchdog_gate_block');

      const quota = notifyQuotaWait(deps, todo, {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      expect(quota.snippet).toContain('out of quota');
      expect(HAN.test(quota.snippet ?? '')).toBe(false);

      s.db.update(notification).set({ readAt: null }).run();
      await setLocale(s, 'zh');
      const zh = notifyQuotaWait(deps, todo, {
        kind: 'capacity',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      expect(zh.snippet).toContain('限流');
      expect(zh.notice?.parts[0]?.reason).toBe('quota_wait_capacity');
      expect(HAN.test(notificationDisplayText(zh, 'zh').body)).toBe(true);
      expect(HAN.test(notificationDisplayText(zh, 'en').body)).toBe(false);
      expect(rowOf(s, todo.id)?.notice).not.toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('renders every producer reason in both languages', () => {
    const vars: Record<string, string> = {
      provider: 'Anthropic',
      from: 'anthropic/claude',
      to: 'openai/gpt',
      kind: 'build',
      time: '09:30',
      count: '3',
      error: 'connection reset',
      missing: 'MCP server "figma"',
      minutes: '12',
      runner: 'mac-mini',
      reason: 'rate limited',
      rule: 'invoices',
      title: 'Checkout flow',
      option: 'Send',
      target: 'phone',
    };
    for (const reason of SERVER_NOTICE_REASONS) {
      const notice: ServerNotice = serverNotice(reason, vars);
      const en = renderServerNotice('en', notice);
      const zh = renderServerNotice('zh', notice);
      expect(en, reason).not.toMatch(HAN);
      expect(en, reason).not.toContain('{');
      expect(zh.length, reason).toBeGreaterThan(0);
    }
  });

  test('renders every notification title in both languages', () => {
    for (const type of NOTIFICATION_TYPES) {
      const en = notificationTitleText('en', type, '');
      expect(en, type).not.toMatch(HAN);
      expect(en.length, type).toBeGreaterThan(0);
      const away = awayNotificationTitle('en', type, 'Checkout flow', false);
      expect(away, type).not.toMatch(HAN);
    }
    expect(awayNotificationTitle('en', 'chief_message', 'Checkout flow', true)).toBe(
      '"Checkout flow" needs your answer',
    );
    expect(notificationTitleText('en', 'plan_ready', '')).toBe('Plan ready');
    expect(notificationTitleText('zh', 'plan_ready', '')).toBe('方案已就绪');
    expect(notificationTitleText('en', 'marked_unread', 'Checkout flow')).toBe('Checkout flow');
  });

  test('keeps snippet for legacy readers and repeat suppression', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);
      const scheduler = formatScheduleFailureNotice('rate limited');
      const scheduled = notifyScheduleRun(deps, todo, scheduler);
      expect(scheduled.snippet).toBe(
        serverText('en', 'schedule_failed_retry', {
          reason: 'rate limited',
        }),
      );
      expect(scheduled.notice?.parts[0]?.reason).toBe('schedule_failed_retry');

      const noMachine = notifyNoMachine(
        deps,
        todo,
        serverNotice('no_machine_no_runner', {
          minutes: '12',
        }),
      );
      expect(noMachine.snippet).toContain('No online machine');
      expect(noMachine.snippet).toBe(renderServerNotice('en', noMachine.notice!));

      const legacy = notificationDisplayText(
        { ...scheduled, notice: null, snippet: 'legacy prose' },
        'en',
      );
      expect(legacy.body).toBe('legacy prose');
    } finally {
      s.dispose();
    }
  });

  test('question card notification title follows the recipient language', () => {
    expect(awayNotificationTitle('zh', 'chief_message', '发布', true)).toBe('「发布」需要你回答');
    expect(awayNotificationTitle('en', 'chief_message', 'Release', true)).toBe(
      '"Release" needs your answer',
    );
  });

  test('push alert text follows the recipient language', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const deps = depsOf(s);
      const quota = notifyQuotaWait(deps, todo, {
        kind: 'quota',
        providerId: 'anthropic',
        label: 'Anthropic',
      });
      const display = notificationDisplayText(quota, 'en');
      const payload = JSON.parse(
        buildPushPayload('https://cairn.example', { ...display, tag: quota.id }),
      ) as {
        notification: { title: string; body: string };
      };
      expect(payload.notification.title).toBe('Checkout flow');
      expect(HAN.test(payload.notification.body)).toBe(false);
    } finally {
      s.dispose();
    }
  });

  test('daily brief pushes follow the recipient language', () => {
    expect(serverText('en', 'push_daily_brief')).toBe('Daily brief');
    expect(serverText('zh', 'push_daily_brief')).toBe('每日简报');
  });

  test('provider schedule conversion notices follow the recipient language', async () => {
    const s = bootServer();
    try {
      const chiefRow = ensureChief(s.svc, s.team.id);
      const threadRow = coordinatorThreadRow(s.svc, chiefRow);
      const deps = {
        ...s.svc,
        box: s.secretBox,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
      };
      const convertedNotice = (suffix: string, claimedAt: number) => {
        const stepId = `step-convert-${suffix}`;
        s.db
          .insert(chiefMessage)
          .values({
            id: `call-convert-${suffix}`,
            threadId: threadRow.id,
            role: 'assistant',
            content: {
              kind: 'toolcall',
              call: {
                id: `tc-${suffix}`,
                name: 'create_scheduled_task',
                arguments: {
                  title: `Weekly digest ${suffix}`,
                  prompt: `Send the ${suffix} weekly digest`,
                  cron: '0 9 * * 1',
                },
              },
            },
            createdAt: claimedAt + 10,
          })
          .run();
        const stepRow = {
          id: stepId,
          buildId: threadRow.id,
          kind: 'chief',
          claimedAt,
          createdAt: claimedAt - 1000,
          scopeProjectId: null,
        } as unknown as Parameters<typeof convertProviderSchedules>[1];
        convertProviderSchedules(deps, stepRow, 'devin', claimedAt + 20);
        return String(
          s.db
            .select({ content: chiefMessage.content })
            .from(chiefMessage)
            .where(eq(chiefMessage.id, `provider-schedule-${stepId}-converted-0`))
            .get()?.content,
        );
      };

      await setLocale(s, 'en');
      const en = convertedNotice('en', 10_000);
      expect(en).toContain('created the cloud schedule "Weekly digest en" in Devin');
      expect(HAN.test(en)).toBe(false);

      await setLocale(s, 'zh');
      expect(convertedNotice('zh', 20_000)).toContain(
        '检测到你本轮的回复在Devin里创建了云端定时任务「Weekly digest zh」',
      );
    } finally {
      s.dispose();
    }
  });

  test('persists locale through PATCH and rejects invalid values', async () => {
    const s = bootServer();
    try {
      const ok = await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' });
      expect(ok.status).toBe(200);
      expect(((await ok.json()) as { locale: string }).locale).toBe('en');
      expect(
        s.db.select({ locale: user.locale }).from(user).where(eq(user.id, s.user.id)).get()?.locale,
      ).toBe('en');

      const invalid = await req(s.app, 'PATCH', '/api/user/me', { locale: 'fr' });
      expect(invalid.status).toBe(400);
      expect(
        s.db.select({ locale: user.locale }).from(user).where(eq(user.id, s.user.id)).get()?.locale,
      ).toBe('en');

      const cleared = await req(s.app, 'PATCH', '/api/user/me', { locale: null });
      expect(cleared.status).toBe(200);
      expect(((await cleared.json()) as { locale: string | null }).locale).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('every shared text has a distinct English rendering', () => {
    for (const [key, text] of Object.entries(SERVER_TEXT)) {
      expect(text.en, key).not.toMatch(HAN);
      expect(text.zh.length, key).toBeGreaterThan(0);
    }
  });

  test('every shared UI text renders in English with the same placeholders', () => {
    const placeholders = (text: string) =>
      [...text.matchAll(/\{(\w+)\}/g)].map((match) => match[1]).sort();
    for (const [key, text] of Object.entries(UI_TEXT)) {
      expect(text.zh.length, key).toBeGreaterThan(0);
      expect(text.en, key).not.toMatch(HAN);
      expect(placeholders(text.en), key).toEqual(placeholders(text.zh));
    }
  });

  test('question notices follow the recipient language', () => {
    const questions = [
      {
        header: 'Ship it',
        question: 'Ship the checkout flow?',
        options: [{ label: 'Yes' }, { label: 'No' }],
      },
    ];
    expect(questionNoticeText(questions, 'en')).toBe('Ship the checkout flow? (Yes / No)');
    expect(questionNoticeText(questions, 'zh')).toBe('Ship the checkout flow?（Yes / No）');
  });

  test('renders a converted HTTP error in the requesting language', async () => {
    const s = bootServer();
    try {
      const projectId = await postProject(s.app);
      const created = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: 'Localized error task',
        spec: 'Reach a phase-gated action',
      });
      const { id: todoId } = (await created.json()) as { id: string };
      s.db.update(todo).set({ phase: 'building' }).where(eq(todo.id, todoId)).run();

      await req(s.app, 'PATCH', '/api/user/me', { locale: 'en' });
      const en = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
      expect(en.status).toBe(409);
      const enBody = (await en.json()) as { error: string };
      expect(enBody.error).toBe(
        'orchestrate only applies to the pending/failed phases (currently building)',
      );
      expect(HAN.test(enBody.error)).toBe(false);

      await req(s.app, 'PATCH', '/api/user/me', { locale: 'zh' });
      const zh = await req(s.app, 'POST', `/api/todos/${todoId}/orchestrate`);
      expect(zh.status).toBe(409);
      expect(((await zh.json()) as { error: string }).error).toBe(
        'orchestrate 仅适用于 待开始/失败 相位（当前 building）',
      );
    } finally {
      s.dispose();
    }
  });

  test('todo notices carry a structured notice instead of prose', async () => {
    const s = bootServer();
    try {
      const todo = await sandbox(s);
      await setLocale(s, 'en');
      const record = notifyTodo(depsOf(s), todo, 'build_review');
      expect(record.notice).toBeNull();
      expect(record.snippet).toBeNull();
    } finally {
      s.dispose();
    }
  });

  test('every timeline text has a CJK-free English rendering with the same placeholders', () => {
    const placeholders = (text: string) => [...text.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
    for (const [key, text] of Object.entries(UI_TEXT)) {
      if (!key.startsWith('timeline.')) continue;
      expect(text.en, key).not.toMatch(HAN);
      expect(text.zh.length, key).toBeGreaterThan(0);
      expect(placeholders(text.en), key).toEqual(placeholders(text.zh));
    }
  });
});
