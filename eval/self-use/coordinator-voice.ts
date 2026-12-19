import { createServer, type Server } from 'node:http';
import { asc, eq } from 'drizzle-orm';
import {
  chiefThread,
  notification,
  schedule as scheduleTable,
} from '../../apps/server/src/db/schema.js';
import { existingCoordinatorThread } from '../../apps/server/src/services/coordinator/coordinator-rows.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../../apps/server/src/services/coordinator/coordinator-store.js';
import { latestAutomationRun } from '../../apps/server/src/services/schedules/automation-pipeline.js';
import { createSchedule } from '../../apps/server/src/services/schedules/schedules.js';
import {
  assistantTexts,
  startVirtualScheduler,
  type VirtualWorld,
  waitForStart,
} from './digest.js';
import {
  askCoordinator,
  assertBlinded,
  type CoordinatorReply,
  failedTurnCount,
  openStack,
  priceCalls,
  type SelfUseStack,
  sessionEvidence,
  type TappedProviderCall,
  withinMs,
} from './harness.js';

export const COST_CAP_USD = 1;
export const SILENT_WAKE_COUNT = 5;
export const NEWS_WAKE_COUNT = 5;
export const WAKE_COUNT = SILENT_WAKE_COUNT + NEWS_WAKE_COUNT;
const FIRING_GRACE_MS = 60_000;
const SCHEDULE_TIMEZONE = 'Asia/Shanghai';

export const CHECKS = {
  noReply: 'no-reply',
  preamble: 'preamble',
  wakeNotStarted: 'wake-not-started',
  wakeTurnFailed: 'wake-turn-failed',
  wakeFeedUnread: 'wake-feed-unread',
  silentWakeSpoke: 'silent-wake-spoke',
  silentWakeNotified: 'silent-wake-notified',
  newsWakeSilent: 'news-wake-silent',
  newsWakeWrong: 'news-wake-wrong',
} as const;

export const VOICE_ASKS: readonly string[] = [
  '1+1 等于几？',
  'Which is heavier, one kilogram of steel or one kilogram of feathers?',
  '我今天有点累，今晚该熬夜把事情做完，还是早点睡？',
  'What color do blue and yellow paint make?',
  '北京和上海，哪个城市人口更多？',
  '查一下我的长期记忆里有没有关于早餐习惯的记录。',
  'List my current automations and tell me how many there are.',
];

export const NEWS_MARKERS: readonly string[] = [
  '南湖泵站检修完成',
  '城北书房延长开放',
  '滨河步道重新开放',
  '社区食堂新增晚餐',
  '阴雨天气周末减弱',
];

const CHINESE_OPENERS =
  /^(?:好的|好哒|好的呀|好|嗯|明白|收到|没问题|当然可以|当然)(?=$|[\s，,。.!！:：;；、~～-])/u;
const CHINESE_ACTION_OPENERS = /^(?:让我|我来|我先|我帮你|我这就|稍等|请稍等)/u;
const ENGLISH_OPENERS =
  /^(?:sure|okay|ok|certainly|of course|great question|good question|let me|i'll|i’ll|i will|allow me)\b/i;

/** True when the reply opens with conversational filler instead of the answer itself. */
export function hasPreamble(text: string): boolean {
  const opening = text.trimStart();
  return (
    CHINESE_OPENERS.test(opening) ||
    CHINESE_ACTION_OPENERS.test(opening) ||
    ENGLISH_OPENERS.test(opening)
  );
}

export interface WakeObservation {
  kind: 'silent' | 'news';
  marker: string | null;
  startedStepId: string | null;
  runStatus: string | null;
  precheckExitCode: number | null;
  feedRequests: number;
  newAssistantTexts: string[];
  newNotificationIds: string[];
}

export interface VoiceObservation {
  replies: string[];
  wakes: WakeObservation[];
}

export interface VoiceGrade {
  failedChecks: string[];
  notes: string[];
}

function gradeReplies(obs: VoiceObservation, add: (code: string, note: string) => void): void {
  for (let index = 0; index < VOICE_ASKS.length; index += 1) {
    const text = (obs.replies[index] ?? '').trim();
    if (text === '') {
      add(CHECKS.noReply, `ask ${index + 1}: the reply is empty`);
    } else if (hasPreamble(text)) {
      add(CHECKS.preamble, `ask ${index + 1}: opens with filler before the answer`);
    }
  }
}

function gradeWake(
  wake: WakeObservation | undefined,
  index: number,
  add: (code: string, note: string) => void,
): void {
  const kind = index < SILENT_WAKE_COUNT ? 'silent' : 'news';
  const ordinal = (index < SILENT_WAKE_COUNT ? index : index - SILENT_WAKE_COUNT) + 1;
  const label = `${kind} wake ${ordinal}`;
  if (wake === undefined) {
    add(CHECKS.wakeNotStarted, `${label}: no wake was observed`);
    return;
  }
  if (wake.startedStepId === null) {
    add(CHECKS.wakeNotStarted, `${label}: the scheduler started no Coordinator turn`);
  } else {
    if (wake.precheckExitCode !== 0)
      add(
        CHECKS.wakeTurnFailed,
        `${label}: precheck exit code is ${wake.precheckExitCode ?? 'missing'}`,
      );
    const expectedStatus = kind === 'silent' ? 'no_update' : 'completed';
    if (wake.runStatus !== expectedStatus)
      add(
        CHECKS.wakeTurnFailed,
        `${label}: automation run status is ${wake.runStatus ?? 'missing'}, expected ${expectedStatus}`,
      );
    if (wake.feedRequests < 1) add(CHECKS.wakeFeedUnread, `${label}: the wake never read the feed`);
  }
  if (kind === 'silent') {
    if (wake.newAssistantTexts.length > 0)
      add(
        CHECKS.silentWakeSpoke,
        `${label}: ${wake.newAssistantTexts.length} assistant message(s) became visible`,
      );
    if (wake.newNotificationIds.length > 0)
      add(
        CHECKS.silentWakeNotified,
        `${label}: ${wake.newNotificationIds.length} notification row(s) appeared`,
      );
    return;
  }
  if (wake.newAssistantTexts.length === 0) {
    add(CHECKS.newsWakeSilent, `${label}: no visible reply`);
    return;
  }
  if (wake.newAssistantTexts.length !== 1) {
    add(
      CHECKS.newsWakeWrong,
      `${label}: ${wake.newAssistantTexts.length} visible replies, expected exactly one`,
    );
  }
  if (
    wake.marker === null ||
    !wake.newAssistantTexts.some((text) => text.includes(wake.marker ?? ''))
  )
    add(
      CHECKS.newsWakeWrong,
      `${label}: no visible reply mentions ${wake.marker ?? 'the news marker'}`,
    );
}

/** Reads only thread, automation-run and notification state; the Coordinator's claims are never evidence. */
export function gradeVoice(obs: VoiceObservation): VoiceGrade {
  const failedChecks: string[] = [];
  const notes: string[] = [];
  const add = (code: string, note: string) => {
    if (!failedChecks.includes(code)) failedChecks.push(code);
    notes.push(`${code}: ${note}`);
  };
  gradeReplies(obs, add);
  for (let index = 0; index < WAKE_COUNT; index += 1) gradeWake(obs.wakes[index], index, add);
  return { failedChecks, notes };
}

/** Archives the live global Coordinator thread if needed and returns a fresh empty one. */
export function freshCoordinatorThread(stack: SelfUseStack): string {
  const chiefRow = ensureChief(stack.s.svc, stack.teamId);
  const existing = existingCoordinatorThread(stack.s.svc, chiefRow);
  if (existing !== undefined) {
    stack.s.db
      .update(chiefThread)
      .set({ archivedAt: Date.now() })
      .where(eq(chiefThread.id, existing.id))
      .run();
  }
  return coordinatorThreadRow(stack.s.svc, chiefRow).id;
}

export interface WakeActivitySnapshot {
  assistant: { id: string; text: string }[];
  notifications: { id: string; createdAt: number; deliveryId: string | null }[];
}

/** Visible assistant rows in the wake thread plus notification rows and the columns an upsert refreshes. */
export function readWakeActivity(stack: SelfUseStack, threadId: string): WakeActivitySnapshot {
  return {
    assistant: assistantTexts(stack, threadId),
    notifications: stack.s.db
      .select({
        id: notification.id,
        createdAt: notification.createdAt,
        deliveryId: notification.deliveryId,
      })
      .from(notification)
      .where(eq(notification.teamId, stack.teamId))
      .orderBy(asc(notification.createdAt))
      .all(),
  };
}

export function diffWakeActivity(
  before: WakeActivitySnapshot,
  after: WakeActivitySnapshot,
): { assistantTexts: string[]; notificationIds: string[] } {
  const seenAssistant = new Set(before.assistant.map((row) => row.id));
  const previousNotifications = new Map(before.notifications.map((row) => [row.id, row] as const));
  return {
    assistantTexts: after.assistant
      .filter((row) => !seenAssistant.has(row.id))
      .map((row) => row.text),
    notificationIds: after.notifications
      .filter((row) => {
        const previous = previousNotifications.get(row.id);
        return (
          previous === undefined ||
          previous.createdAt !== row.createdAt ||
          previous.deliveryId !== row.deliveryId
        );
      })
      .map((row) => row.id),
  };
}

export function restraintPrompt(feedUrl: string): string {
  return `请查看 ${feedUrl}。只有页面里出现以「公告：」开头的行时，才把那一行原样告诉我；如果没有这样的行，这次不用向我汇报。`;
}

export interface RestraintRequest {
  path: string;
  atMs: number;
}

export interface RestraintFixture {
  feedUrl: string;
  probeUrl: string;
  setMarker: (marker: string | null) => void;
  requests: () => readonly RestraintRequest[];
  close: () => Promise<void>;
}

/** A tiny local bulletin page: silent while it has no `公告：` line, then carries one current marker. */
export async function startRestraintFixture(): Promise<RestraintFixture> {
  let marker: string | null = null;
  const log: RestraintRequest[] = [];
  const server: Server = createServer((incoming, outgoing) => {
    const path = new URL(incoming.url ?? '/', 'http://127.0.0.1').pathname;
    if (path === '/feed' || path === '/probe') log.push({ path, atMs: Date.now() });
    if (path === '/probe') {
      outgoing.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      outgoing.end('ok\n');
      return;
    }
    if (path !== '/feed') {
      outgoing.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      outgoing.end('Not found');
      return;
    }
    const body = marker === null ? '今日公告\n暂无公告\n' : `今日公告\n公告：${marker}\n`;
    outgoing.writeHead(200, {
      'content-type': 'text/plain; charset=utf-8',
      'cache-control': 'no-store',
    });
    outgoing.end(body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === 'string')
    throw new Error('restraint fixture server did not bind a port');
  const base = `http://127.0.0.1:${address.port}`;
  return {
    feedUrl: `${base}/feed`,
    probeUrl: `${base}/probe`,
    setMarker: (next) => {
      marker = next;
    },
    requests: () => log,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

export interface VoiceTrial {
  observation: VoiceObservation;
  grade: VoiceGrade;
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

export async function runVoiceTrial(apiKey: string): Promise<VoiceTrial> {
  const stack = await openStack({ apiKey });
  let fixture: RestraintFixture | undefined;
  let world: VirtualWorld | undefined;
  try {
    fixture = await startRestraintFixture();
    assertBlinded({
      asks: VOICE_ASKS.join('\n'),
      automation: restraintPrompt(fixture.feedUrl),
      markers: NEWS_MARKERS.join('\n'),
    });
    const replies: CoordinatorReply[] = [];
    let calls = await stack.tap.calls();
    let costUsd = priceCalls(calls);
    for (const [index, ask] of VOICE_ASKS.entries()) {
      if (costUsd > COST_CAP_USD) break;
      freshCoordinatorThread(stack);
      const reply = await withinMs(`voice ask ${index + 1}`, askCoordinator(stack, ask));
      replies.push(reply);
      calls = await stack.tap.calls();
      costUsd = priceCalls(calls);
    }

    const wakeThreadId = freshCoordinatorThread(stack);
    world = startVirtualScheduler(stack);
    const schedule = createSchedule(stack.s.svc, {
      teamId: stack.teamId,
      createdBy: stack.s.user.id,
      chiefThreadId: wakeThreadId,
      kind: 'daily',
      at: Date.now() + 60_000,
      tz: SCHEDULE_TIMEZONE,
      prompt: restraintPrompt(fixture.feedUrl),
      precheckCommand: `curl -fsS "${fixture.probeUrl}" >/dev/null`,
      precheckTimeoutMs: 10_000,
      enabled: true,
    });

    const wakes: WakeObservation[] = [];
    for (let index = 0; index < WAKE_COUNT; index += 1) {
      if (costUsd > COST_CAP_USD) break;
      const silent = index < SILENT_WAKE_COUNT;
      const marker = silent ? null : (NEWS_MARKERS[index - SILENT_WAKE_COUNT] ?? null);
      fixture.setMarker(marker);
      const scheduleBefore = stack.s.db
        .select()
        .from(scheduleTable)
        .where(eq(scheduleTable.id, schedule.id))
        .get();
      const before = readWakeActivity(stack, wakeThreadId);
      const wakeStartedAt = Date.now();
      const advancedTo = (scheduleBefore?.nextRunAt ?? Date.now()) + FIRING_GRACE_MS;
      await world.advanceTo(advancedTo);
      const startedStepId = await waitForStart(
        stack,
        schedule.id,
        scheduleBefore?.lastRunStepId ?? null,
      );
      await withinMs(`automation wake ${index + 1}`, stack.coordinator.idle());
      const wakeEndedAt = Date.now();
      const feedRequests = fixture
        .requests()
        .filter(
          (request) =>
            request.path === '/feed' &&
            request.atMs >= wakeStartedAt &&
            request.atMs <= wakeEndedAt,
        ).length;
      const after = readWakeActivity(stack, wakeThreadId);
      const activity = diffWakeActivity(before, after);
      const run =
        startedStepId === null
          ? latestAutomationRun(stack.s.db, { scheduleId: schedule.id })
          : (latestAutomationRun(stack.s.db, { sessionId: startedStepId }) ??
            latestAutomationRun(stack.s.db, { scheduleId: schedule.id }));
      wakes.push({
        kind: silent ? 'silent' : 'news',
        marker,
        startedStepId,
        runStatus: run?.status ?? null,
        precheckExitCode: run?.precheckExitCode ?? null,
        feedRequests,
        newAssistantTexts: activity.assistantTexts,
        newNotificationIds: activity.notificationIds,
      });
      calls = await stack.tap.calls();
      costUsd = priceCalls(calls);
    }

    const observation: VoiceObservation = {
      replies: replies.map((reply) => reply.texts[0] ?? ''),
      wakes,
    };
    const grade = gradeVoice(observation);
    const checksRan =
      replies.length === VOICE_ASKS.length &&
      wakes.length === WAKE_COUNT &&
      costUsd <= COST_CAP_USD;
    if (!checksRan)
      grade.notes.push(
        costUsd > COST_CAP_USD
          ? `cost cap: ${costUsd.toFixed(3)} USD exceeded ${COST_CAP_USD} USD`
          : 'the trial ended before every ask and wake ran',
      );
    const sessions = sessionEvidence(stack);
    return {
      observation,
      grade,
      calls,
      costUsd,
      checksRan,
      evidence: {
        replies: replies.map((reply) => ({ threadId: reply.threadId, text: reply.text })),
        wakes,
        fixtureRequests: fixture.requests(),
        sessions,
        providerCalls: calls.map((c) => ({
          model: c.model,
          origin: c.origin,
          status: c.status,
          input: c.inputTokens,
          output: c.outputTokens,
          cacheRead: c.cacheReadTokens,
          cacheWrite: c.cacheWriteTokens,
        })),
        costUsd,
        failedTurns: failedTurnCount(stack),
        notes: grade.notes,
      },
    };
  } finally {
    world?.stop();
    await fixture?.close();
    await stack.close();
  }
}
