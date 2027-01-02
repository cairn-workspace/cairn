import { type Phase, redactSecrets, type StreamRecord } from '@cairn/shared';
import { desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { databaseIdentity } from '../../db/identity.js';
import {
  message as messageTable,
  session as sessionTable,
  todo as todoTable,
} from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import type { OarStreamStore } from '../../runtime/oar/oar-stream-store.js';
import { restsOnResult } from './phase.js';

export interface TaskThreadRecap {
  readonly todoId: string;
  readonly sleeping: boolean;
  readonly sessionStatus: string | null;
  readonly phase: Phase;
  readonly summary: string;
  readonly goal: string;
  readonly state: string;
  readonly nextStep: string;
  readonly wordCount: number;
  readonly source: 'oar_records' | 'db_messages' | 'todo_only';
  readonly cached: boolean;
  readonly updatedAt: number;
}

type RecapLocale = 'en' | 'zh';

interface RecapCacheEntry {
  readonly fingerprint: string;
  readonly recap: Omit<TaskThreadRecap, 'cached'>;
}

const MAX_RECAP_WORDS = 40;
const MAX_CACHE_ENTRIES = 500;
const HAN_CHAR_PATTERN = /\p{Script=Han}/u;

function isSleepingSessionStatus(status: string): boolean {
  switch (status) {
    case 'warm_idle':
    case 'disposed':
    case 'completed':
    case 'failed':
    case 'aborted':
    case 'interrupted':
    case 'rate_limited':
    case 'parked_offline':
      return true;
    default:
      return false;
  }
}

const recapCacheByDb = new WeakMap<Db, Map<string, RecapCacheEntry>>();

function cacheFor(db: Db): Map<string, RecapCacheEntry> {
  const key = databaseIdentity(db);
  let map = recapCacheByDb.get(key);
  if (map === undefined) {
    map = new Map<string, RecapCacheEntry>();
    recapCacheByDb.set(key, map);
  }
  return map;
}

function extractText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(extractText).join('');
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    for (const key of ['text', 'content', 'message']) {
      const text = extractText(record[key]);
      if (text !== '') return text;
    }
  }
  return '';
}

function cleanPlainText(raw: unknown): string {
  const text = extractText(raw);
  if (text.trim() === '') return '';
  const redacted = String(redactSecrets(text).value ?? '');
  return redacted
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]+\)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[#>*_~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function countRecapWords(text: string): number {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  return trimmed.split(/\s+/).filter((token) => token.length > 0).length;
}

function trimWords(text: string, maxWords: number): string {
  const trimmed = text.trim();
  if (HAN_CHAR_PATTERN.test(trimmed)) {
    const maxChars = Math.max(12, maxWords * 3);
    const chars = Array.from(trimmed);
    if (chars.length <= maxChars) return trimmed;
    const clipped = chars
      .slice(0, maxChars)
      .join('')
      .replace(/[,;:，；：\-–—]+$/u, '');
    return `${clipped}…`;
  }
  const words = trimmed.split(/\s+/).filter((token) => token.length > 0);
  if (words.length <= maxWords) return words.join(' ');
  const clipped = words
    .slice(0, maxWords)
    .join(' ')
    .replace(/[,;:\-–—]+$/u, '');
  return `${clipped}…`;
}

function firstClause(text: string, maxWords: number): string {
  const cleaned = text.trim();
  if (cleaned === '') return '';
  const sentence = cleaned.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/u)[0] ?? cleaned;
  return trimWords(sentence.replace(/[.!?。！？]+$/u, ''), maxWords);
}

function ensurePeriod(text: string, locale: RecapLocale): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  if (/[.!?。！？…]$/u.test(trimmed)) return trimmed;
  return locale === 'zh' ? `${trimmed}。` : `${trimmed}.`;
}

function resolveRecapLocale(texts: readonly string[], acceptLanguage?: string): RecapLocale {
  if (texts.some((t) => HAN_CHAR_PATTERN.test(t))) return 'zh';
  if (acceptLanguage !== undefined && /^\s*zh\b/i.test(acceptLanguage)) return 'zh';
  return 'en';
}

function statePhrase(phase: Phase, sessionStatus: string | null, locale: RecapLocale): string {
  if (locale === 'zh') {
    if (sessionStatus === 'disposed') {
      if (phase === 'needs_input') return '执行器空闲回收，等待你的确认';
      if (phase === 'done') return '任务已完成，执行器已空闲回收';
      if (phase === 'failed') return '运行失败，执行器已回收';
      return '线程休眠中（执行器已空闲回收）';
    }
    if (sessionStatus === 'warm_idle') {
      if (phase === 'needs_input') return '执行器空闲，等待你的输入';
      if (phase === 'done') return '任务已完成，执行器空闲';
      return '线程休眠中（执行器空闲）';
    }
    if (sessionStatus === 'rate_limited') return '因供应商配额受限已暂停';
    if (sessionStatus === 'parked_offline') return '因运行器离线已暂停';
    switch (phase) {
      case 'needs_input':
        return '已暂停，等待输入';
      case 'done':
        return '已完成';
      case 'failed':
        return '上次运行失败';
      case 'stopped':
        return '已由用户停止';
      case 'waiting_merge':
        return '已进入合并队列';
      case 'building':
        return '进行中';
      case 'queued':
        return '排队等待启动';
      case 'closed':
        return '已关闭';
      default:
        return '尚未开始';
    }
  }
  if (sessionStatus === 'disposed') {
    if (phase === 'needs_input') return 'Worker is idle-evicted and waiting for your review';
    if (phase === 'done') return 'Work finished and the idle worker was evicted';
    if (phase === 'failed') return 'Run failed and the worker was evicted';
    return 'Thread is sleeping (worker idle-evicted)';
  }
  if (sessionStatus === 'warm_idle') {
    if (phase === 'needs_input') return 'Worker is idle and waiting for input';
    if (phase === 'done') return 'Work completed and the worker is idle';
    return 'Thread is sleeping (worker idle)';
  }
  if (sessionStatus === 'rate_limited') return 'Paused on provider quota limit';
  if (sessionStatus === 'parked_offline') return 'Paused while runner is offline';
  switch (phase) {
    case 'needs_input':
      return 'Paused waiting for input';
    case 'done':
      return 'Completed';
    case 'failed':
      return 'Failed on last run';
    case 'stopped':
      return 'Stopped by user';
    case 'waiting_merge':
      return 'Ready in merge queue';
    case 'building':
      return 'In progress';
    case 'queued':
      return 'Queued to start';
    case 'closed':
      return 'Closed';
    default:
      return 'Not started yet';
  }
}

function nextStepPhrase(
  phase: Phase,
  sessionStatus: string | null,
  hasMergeConflict: boolean,
  hasChanges: boolean,
  locale: RecapLocale,
): string {
  if (locale === 'zh') {
    if (hasMergeConflict) return '下一步：解决合并冲突后再合入。';
    if (sessionStatus === 'rate_limited') return '下一步：等待配额重置或切换账号。';
    if (sessionStatus === 'parked_offline') return '下一步：重新连接运行器或转交任务。';
    switch (phase) {
      case 'needs_input':
        return hasChanges ? '下一步：检查变更或继续追问。' : '下一步：回复以继续该线程。';
      case 'failed':
        return '下一步：查看错误并重试。';
      case 'stopped':
        return '下一步：发送追问以恢复执行。';
      case 'waiting_merge':
        return '下一步：等待合并队列完成。';
      case 'done':
        return '下一步：核验结果或归档。';
      case 'building':
        return '下一步：继续关注进度或发送 /btw。';
      default:
        return '下一步：准备好后开始或跟进。';
    }
  }
  if (hasMergeConflict) return 'Next: resolve the merge conflict before landing.';
  if (sessionStatus === 'rate_limited') return 'Next: wait for quota reset or switch account.';
  if (sessionStatus === 'parked_offline') return 'Next: reconnect the runner or hand off.';
  switch (phase) {
    case 'needs_input':
      return hasChanges
        ? 'Next: review the changes or send a follow-up.'
        : 'Next: reply to continue this thread.';
    case 'failed':
      return 'Next: inspect the error and retry.';
    case 'stopped':
      return 'Next: send a follow-up to resume.';
    case 'waiting_merge':
      return 'Next: wait for merge queue completion.';
    case 'done':
      return 'Next: verify results or archive.';
    case 'building':
      return 'Next: monitor progress or send /btw.';
    default:
      return 'Next: start or follow up when ready.';
  }
}

function latestUserAndAssistantFromOar(records: readonly StreamRecord[]): {
  firstUser: string;
  lastAssistant: string;
} {
  let firstUser = '';
  let lastAssistant = '';
  let assistantBuffer = '';
  for (const record of records) {
    if (record.kind === 'user') {
      if (assistantBuffer !== '') {
        const cleanedTurn = cleanPlainText(assistantBuffer);
        if (cleanedTurn !== '') lastAssistant = cleanedTurn;
        assistantBuffer = '';
      }
      if (firstUser === '') {
        firstUser = cleanPlainText(record.payload);
      }
    } else if (record.kind === 'assistant') {
      const raw = extractText(record.payload);
      if (raw !== '') assistantBuffer += raw;
    }
  }
  if (assistantBuffer !== '') {
    const cleanedTurn = cleanPlainText(assistantBuffer);
    if (cleanedTurn !== '') lastAssistant = cleanedTurn;
  }
  return { firstUser, lastAssistant };
}

function composeSummary(
  goal: string,
  state: string,
  nextStep: string,
  locale: RecapLocale,
): string {
  const goalClip = firstClause(goal, 10);
  const stateClip = firstClause(state, 18);
  const nextClip = ensurePeriod(trimWords(nextStep, 10), locale);
  const sep = locale === 'zh' ? '：' : ': ';
  const joiner = locale === 'zh' ? '' : ' ';

  const sentence1 = goalClip
    ? ensurePeriod(`${goalClip}${sep}${stateClip}`, locale)
    : ensurePeriod(stateClip, locale);
  const combined = `${sentence1}${joiner}${nextClip}`.trim();
  if (countRecapWords(combined) <= MAX_RECAP_WORDS) return combined;

  const s1Budget = Math.max(12, MAX_RECAP_WORDS - countRecapWords(nextClip));
  const compactS1 = ensurePeriod(
    trimWords(sentence1.replace(/[.!?。！？…]$/u, ''), s1Budget),
    locale,
  );
  const fitted = `${compactS1}${joiner}${nextClip}`.trim();
  return trimWords(fitted, MAX_RECAP_WORDS);
}

export function getTaskThreadRecap(
  deps: { readonly db: Db; readonly store: OarStreamStore },
  teamId: string,
  todoId: string,
  options?: { readonly acceptLanguage?: string },
): TaskThreadRecap {
  const todoRow = deps.db.select().from(todoTable).where(eq(todoTable.id, todoId)).get();
  if (!todoRow || todoRow.teamId !== teamId) throw notFound(`todo ${todoId}`);

  const sessRow = todoRow.latestBuildId
    ? deps.db.select().from(sessionTable).where(eq(sessionTable.id, todoRow.latestBuildId)).get()
    : undefined;

  const latestLegacyMsg =
    sessRow === undefined && todoRow.latestBuildId
      ? deps.db
          .select({ id: messageTable.id, createdAt: messageTable.createdAt })
          .from(messageTable)
          .where(eq(messageTable.conversationId, todoRow.latestBuildId))
          .orderBy(desc(messageTable.createdAt))
          .limit(1)
          .get()
      : undefined;

  const sessionStatus = sessRow?.status ?? null;
  const langKey =
    options?.acceptLanguage !== undefined && /^\s*zh\b/i.test(options.acceptLanguage)
      ? 'zh'
      : 'auto';
  const fingerprint = [
    todoRow.v,
    todoRow.phase,
    todoRow.phaseAt,
    todoRow.latestBuildId ?? 'none',
    sessionStatus ?? 'none',
    sessRow?.nextGlobalSeq ?? 0,
    sessRow?.updatedAt ?? 0,
    latestLegacyMsg?.id ?? 'none',
    langKey,
  ].join('|');

  const cache = cacheFor(deps.db);
  const hit = cache.get(todoId);
  if (hit !== undefined && hit.fingerprint === fingerprint) {
    return { ...hit.recap, cached: true };
  }

  let source: TaskThreadRecap['source'] = 'todo_only';
  let firstUser = '';
  let lastAssistant = '';

  if (sessRow !== undefined) {
    const records = deps.store.readAll(sessRow.id);
    if (records.length > 0) {
      source = 'oar_records';
      const extracted = latestUserAndAssistantFromOar(records);
      firstUser = extracted.firstUser;
      lastAssistant = extracted.lastAssistant;
    }
  } else if (todoRow.latestBuildId) {
    const rows = deps.db
      .select({ role: messageTable.role, content: messageTable.content })
      .from(messageTable)
      .where(eq(messageTable.conversationId, todoRow.latestBuildId))
      .all();
    if (rows.length > 0) {
      source = 'db_messages';
      for (const row of rows) {
        if (row.role === 'user' && firstUser === '') {
          firstUser = cleanPlainText(row.content);
        } else if (row.role === 'assistant') {
          const text = cleanPlainText(row.content);
          if (text !== '') lastAssistant = text;
        }
      }
    }
  }

  const phase = todoRow.phase as Phase;
  const sleeping =
    sessionStatus !== null
      ? isSleepingSessionStatus(sessionStatus) || phase !== 'building'
      : phase !== 'building';

  const cleanTitle = cleanPlainText(todoRow.title);
  const cleanSpec = cleanPlainText(todoRow.spec);
  const locale = resolveRecapLocale(
    [cleanTitle, firstUser, lastAssistant, cleanSpec],
    options?.acceptLanguage,
  );

  const goal =
    cleanTitle || firstUser || cleanSpec || (locale === 'zh' ? '任务线程' : 'Task thread');
  const resultReady = restsOnResult(todoRow);
  const baseState = resultReady
    ? locale === 'zh'
      ? '调研已有结论'
      : 'The research has its result'
    : statePhrase(phase, sessionStatus, locale);
  const assistantClause = lastAssistant ? firstClause(lastAssistant, 14) : '';
  const state =
    assistantClause && Array.from(assistantClause).length > 1
      ? `${baseState} — ${assistantClause}`
      : baseState;
  const nextStep = resultReady
    ? locale === 'zh'
      ? '下一步：看结论，继续追问或归档。'
      : 'Next: read the result, then ask more or archive.'
    : nextStepPhrase(
        phase,
        sessionStatus,
        Boolean(sessRow?.mergeConflict),
        Boolean(todoRow.hasChanges),
        locale,
      );
  const summary = composeSummary(goal, state, nextStep, locale);
  const recap: Omit<TaskThreadRecap, 'cached'> = {
    todoId,
    sleeping,
    sessionStatus,
    phase,
    summary,
    goal: firstClause(goal, 12),
    state: firstClause(state, 18),
    nextStep,
    wordCount: countRecapWords(summary),
    source,
    updatedAt: Math.max(
      todoRow.phaseAt ?? 0,
      sessRow?.updatedAt ?? 0,
      latestLegacyMsg?.createdAt ?? 0,
    ),
  };

  if (cache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) cache.delete(oldestKey);
  }
  cache.set(todoId, { fingerprint, recap });

  return { ...recap, cached: false };
}
