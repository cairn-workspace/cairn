import type {
  MachineDoneBody,
  ModelUsage,
  OtelObservation,
  StepFailureCode,
  StepFailureDetail,
} from '@cairn/shared';
import {
  CHIEF_TURN_ERROR_KIND,
  DONE_ANNOUNCEMENT,
  formatSkillRouteSection,
  isInfoOutput,
  nextIndexFinder,
  OWN_BROWSER_TOOL,
  orchestratedTodoIdOf,
  stripTurnContext,
  suggestSkillsForMessage,
  TRANSCRIPT_PROMPT_ROW_ID_PREFIX,
  TURN_STATE_OPEN,
  turnStateDelta,
} from '@cairn/shared';
import { otlpTraceIdOfStep } from '@cairn/shared/otel';
import { and, asc, desc, eq, inArray, isNull, notLike, or, sql } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { runAfterCommit } from '../db/commit-effects.js';
import {
  chiefMessage,
  chiefThread,
  chiefTurnUsage,
  coordinatorInput,
  provider,
  type StepFallbackRow,
  type StepRanModel,
  schedule,
  todo,
  tokenUsage,
} from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import { emitLangfuseScore, emitRuntimeStepSpan } from '../runtime-otel.js';
import {
  antigravitySubscriptionAllowsRunner,
  enabledAntigravitySubscriptionId,
} from './antigravity-subscriptions.js';
import {
  chiefClaimContext,
  coordinatorTurnState,
  finishChiefTurn,
  notifyChiefTurn,
  parseChiefTrigger,
  promoteSilentResultReply,
  recoverGateWake,
} from './chief.js';
import { CHIEF_TURN_END_REASON, cancelPendingQuestions } from './chief-question-store.js';
import { chiefRowOf, stepScopeProject } from './chief-rows.js';
import { isOwnerTurn } from './chief-store.js';
import { recordChiefStop, steeredMessageScopes } from './chief-turns.js';
import { coordinatorInServerEnabled, coordinatorRunsOnPi } from './coordinator-context.js';
import {
  clearRelayResponsiveness,
  trackRelayResponsivenessClaim,
} from './coordinator-relay-responsiveness.js';
import { coordinatorRoute } from './coordinator-route.js';
import { openTurnCapture, sealCoordinatorTurnSnapshot } from './coordinator-turn-capture.js';
import { stepRuntimeFor } from './dispatch-eligibility.js';
import { imTurnFinished } from './im/runtime.js';
import { isOwner } from './instance-owner.js';
import {
  isChiefConversation,
  type MachineDeps,
  publishStepStatus,
  type StepRow,
  stepTeamId,
  upsertChiefRow,
} from './machine-deps.js';
import { injectMemoryDocuments } from './memory.js';
import { settleMemoryEditTurn } from './memory-edit-turns.js';
import { resolveSessionMemoryPrompt } from './memory-prefix-cache.js';
import { recallMemorySection } from './memory-recall.js';
import { ranModel } from './model-fallback.js';
import { stepScopeProjectId } from './picked-project.js';
import { projectTurnContextTraced } from './project-instructions.js';
import { convertProviderSchedules } from './provider-schedule-conversion.js';
import { reportAnsweredIn, reportRefCurrent, reportRefOfPrompt } from './report-turn.js';
import { coordinatorProfile } from './routing-rules.js';
import { finishScheduledStep, isValidTimezone, serverTimezone } from './schedules.js';
import { scanTeamSkills } from './skills.js';
import { acquireChiefStepLease, nextClaimGeneration } from './step-lease.js';
import { getTodo, setTodoPhase } from './todos.js';
import { costFromRates, ratesForModel } from './token-usage-cost.js';
import { insertGateAnnouncement } from './transcript.js';
import { turnProvenance } from './turn-provenance.js';
import { pendingWorkerQuestions } from './worker-question-store.js';

type ThreadRow = typeof chiefThread.$inferSelect;

export interface ChiefSubscriptionBind {
  runtime: 'claude-code' | 'devin' | 'antigravity';
  teamId: string;
}

export function serverTurnModel(db: Db, teamId: string, stepRow: StepRow): StepRanModel | null {
  if (!coordinatorInServerEnabled() || stepRow.kind !== 'chief') return null;
  const route = coordinatorRoute(db, teamId, stepScopeProject(db, stepRow), stepRow.buildId);
  const model = route;
  if (
    model === null ||
    model.provider === null ||
    model.modelId === null ||
    stepRuntimeFor(model.provider) !== 'pi'
  )
    return null;
  return {
    provider: model.provider,
    modelId: model.modelId,
    thinkingLevel: route?.thinkingLevel ?? null,
  };
}

export function claimPendingChiefStep(
  db: MachineDeps['db'],
  stepRow: StepRow,
  options: {
    machineId: string | null;
    bind?: ChiefSubscriptionBind | string | null;
    model?: StepRanModel | null;
    fallback?: StepFallbackRow | null;
    mcpGrant?: string[] | null;
    routedFromMachineId?: string | null;
    routedReason?: 'offline' | 'busy' | null;
    stillAuthorized?: () => boolean;
  },
): StepRow | null {
  const bind =
    typeof options.bind === 'string'
      ? { runtime: 'claude-code' as const, teamId: options.bind }
      : (options.bind ?? null);
  if (options.model?.provider === 'antigravity' && bind?.runtime !== 'antigravity') return null;
  const claimed = db.transaction((tx) => {
    const claimedAt = nextClaimGeneration(stepRow, nowMs());
    if (options.stillAuthorized !== undefined && !options.stillAuthorized()) return null;
    const antigravitySubscriptionId =
      bind?.runtime === 'antigravity'
        ? enabledAntigravitySubscriptionId({ db }, bind.teamId, Math.max(claimedAt, nowMs()))
        : null;
    if (
      bind?.runtime === 'antigravity' &&
      (antigravitySubscriptionId === null ||
        options.machineId === null ||
        !antigravitySubscriptionAllowsRunner(db, bind.teamId, options.machineId))
    ) {
      return null;
    }
    if (options.machineId === null) {
      // In-server Chief Coordinator: the `coordinator_input` queue itself is the
      // durable claim. The legacy `step` lease cannot be acquired any more, so
      // verify the queued turn is still pending in the same transaction and use
      // its existence as the claim.
      const input = tx
        .select({ id: coordinatorInput.id })
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.stepId, stepRow.id),
            eq(coordinatorInput.kind, 'initial'),
            eq(coordinatorInput.state, 'pending'),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .get();
      if (input === undefined) return null;
      // A renewed attempt must not inherit a stop row left by a previous attempt.
      tx.delete(chiefMessage)
        .where(eq(chiefMessage.id, `chief-stop-${stepRow.id}`))
        .run();
      tx.update(chiefThread)
        .set({
          activeRun: { phase: 'chief', stepId: stepRow.id, claimedAt },
          updatedAt: claimedAt,
        })
        .where(eq(chiefThread.id, stepRow.buildId))
        .run();
      return {
        ...stepRow,
        status: 'claimed' as const,
        machineId: null,
        claimedAt,
        mcpGrant: options.mcpGrant ?? null,
      };
    }
    const lease = acquireChiefStepLease(tx, stepRow, {
      machineId: options.machineId,
      claimedAt,
      bind,
      antigravitySubscriptionId,
      model: options.model ?? null,
      ...(options.fallback !== undefined ? { fallback: options.fallback } : {}),
      mcpGrant: options.mcpGrant ?? null,
      ...(options.routedFromMachineId !== undefined
        ? { routedFromMachineId: options.routedFromMachineId }
        : {}),
      ...(options.routedReason !== undefined ? { routedReason: options.routedReason } : {}),
    });
    if (lease === null) return null;
    return { ...stepRow, status: 'claimed' as const, machineId: options.machineId, claimedAt };
  });
  if (claimed !== null) {
    openTurnCapture(stepRow.id);
    trackRelayResponsivenessClaim(db, claimed, options.machineId);
  }
  return claimed;
}

function scheduleRowOfStep(db: Db, stepRow: StepRow): typeof schedule.$inferSelect | undefined {
  return db.select().from(schedule).where(eq(schedule.lastRunStepId, stepRow.id)).get();
}

function scheduleZoneOfStep(deps: MachineDeps, stepRow: StepRow): string | null {
  const tz = scheduleRowOfStep(deps.db, stepRow)?.tz ?? null;
  return tz !== null && isValidTimezone(tz) ? tz : null;
}

function scheduleTimeZoneOfStep(deps: MachineDeps, stepRow: StepRow, teamId: string): string {
  const scheduled = scheduleZoneOfStep(deps, stepRow);
  if (scheduled !== null) return scheduled;
  const chiefTz = chiefRowOf(deps, teamId)?.tz ?? null;
  return chiefTz !== null && isValidTimezone(chiefTz) ? chiefTz : serverTimezone();
}

function nowNote(at: number, timeZone: string): string {
  const date = new Date(at);
  const stamp = date.toLocaleString('sv-SE', { timeZone, dateStyle: 'short', timeStyle: 'short' });
  const weekday = date.toLocaleDateString('en-US', { timeZone, weekday: 'long' });
  return `Now: ${stamp}, ${weekday} (${timeZone})`;
}

function sessionTurnStateBaseline(_db: Db, _threadId: string, _sessionId: string): string | null {
  // Per-session turn-state rows lived in the dropped step side tables.
  return null;
}

function turnStateSection(
  deps: MachineDeps,
  stepRow: StepRow,
  threadRow: ThreadRow,
  at: number,
  current: string,
  continuedSessionId: string | null,
): string {
  const baseline =
    continuedSessionId === null
      ? null
      : sessionTurnStateBaseline(deps.db, threadRow.id, continuedSessionId);
  const body = baseline === null ? current : turnStateDelta(baseline, current);
  return [
    TURN_STATE_OPEN,
    nowNote(at, scheduleTimeZoneOfStep(deps, stepRow, threadRow.teamId)),
    ...(body === null ? [] : [body]),
    '</turn_state>',
  ].join('\n');
}

const REPLY_LANGUAGE_GENERIC = "the language of the user's message";
const REPLY_LANGUAGE_MIN_SHARE = 0.15;
const LETTER = /\p{L}/gu;
const REPLY_LANGUAGE_SCRIPTS: readonly [string, RegExp][] = [
  ['Chinese', /[㐀-䶿一-鿿豈-﫿]/g],
  ['Japanese', /[぀-ヿㇰ-ㇿ]/g],
  ['Korean', /[ᄀ-ᅟ㄰-㆏가-힯]/g],
  ['Russian', /\p{Script=Cyrillic}/gu],
  ['Arabic', /[؀-ۿݐ-ݿ]/g],
  ['Hindi', /[ऀ-ॿ]/g],
  ['Thai', /[฀-๿]/g],
];

const QUOTE_OR_LINK_OPENER = /[「『“"`]|https?:\/\/(?=\S)/g;
const QUOTE_ENDS: Record<string, readonly [RegExp, string]> = {
  '「': [/」/g, '」'],
  '『': [/』/g, '』'],
  '“': [/”/g, '”'],
  '"': [/["\n]/g, '"'],
  '`': [/[`\n]/g, '`'],
};

function withoutQuotesAndLinks(words: string): string {
  const closers = new Map(
    Object.entries(QUOTE_ENDS).map(([open, [stop, close]]) => [
      open,
      { endAt: nextIndexFinder(words, new RegExp(stop.source, 'g')), close },
    ]),
  );
  const linkEndAt = nextIndexFinder(words, /\s|$/g);
  const opener = new RegExp(QUOTE_OR_LINK_OPENER.source, 'g');
  let out = '';
  let copied = 0;
  for (let match = opener.exec(words); match !== null; match = opener.exec(words)) {
    const quote = closers.get(match[0]);
    let end: number;
    if (quote === undefined) {
      end = linkEndAt(opener.lastIndex);
    } else {
      const at = quote.endAt(opener.lastIndex);
      if (words.charAt(at) !== quote.close) continue;
      end = at + 1;
    }
    out += `${words.slice(copied, match.index)} `;
    copied = end;
    opener.lastIndex = end;
  }
  return out + words.slice(copied);
}

const ENGLISH_ONLY_WORDS = new Set(
  "the and you your it its this that these those what which who with from into about please should would could can did does have has were been are they them there their how why where when not just than then if but any some our yes don't doesn't didn't can't won't isn't aren't it's i'm let's that's what's i'll i've you're".split(
    ' ',
  ),
);
const ENGLISH_SHARED_WORDS = new Set(
  'a an to of in on for is be do my me we i at as by or so no all up out'.split(' '),
);
const ENGLISH_MIN_SHARE = 0.25;

function looksEnglish(words: string): boolean {
  const tokens =
    words
      .toLowerCase()
      .replace(/’/g, "'")
      .match(/[\p{L}']+/gu) ?? [];
  const own = tokens.filter((token) => ENGLISH_ONLY_WORDS.has(token)).length;
  const shared = tokens.filter((token) => ENGLISH_SHARED_WORDS.has(token)).length;
  return own > 0 && (own + shared) / tokens.length >= ENGLISH_MIN_SHARE;
}

function replyLanguageOf(words: string): string | null {
  const language = scriptLanguageOf(words);
  return language === REPLY_LANGUAGE_GENERIC && looksEnglish(withoutQuotesAndLinks(words))
    ? 'English'
    : language;
}

function scriptLanguageOf(words: string): string | null {
  const own = withoutQuotesAndLinks(words);
  const letters = own.match(LETTER)?.length ?? 0;
  if (letters === 0) return null;
  const counts = new Map(
    REPLY_LANGUAGE_SCRIPTS.map(([name, script]) => [name, own.match(script)?.length ?? 0] as const),
  );
  let best: [string, number] = ['', 0];
  for (const [name, count] of counts) {
    if (count > best[1]) best = [name, count];
  }
  const kana = counts.get('Japanese') ?? 0;
  const han = counts.get('Chinese') ?? 0;
  if (kana > 0 && kana * 2 > han) best = ['Japanese', kana];
  return best[1] / letters >= REPLY_LANGUAGE_MIN_SHARE ? best[0] : REPLY_LANGUAGE_GENERIC;
}

export function ownerTextOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) =>
        block !== null && typeof block === 'object' && 'text' in block
          ? String((block as { text: unknown }).text)
          : '',
      )
      .join('\n');
  }
  return '';
}

const IM_ENVELOPE_BLANK = '\n\n';
const IM_BOILERPLATE = ['对方发来的附件', '（另有', '（这条消息没有文字'];

function senderWordsOf(prompt: string, provenance: string): string {
  const body = prompt.slice(prompt.indexOf('\n') + 1);
  if (provenance.startsWith('im:')) {
    const lines = body.split(IM_ENVELOPE_BLANK).slice(1).join('\n\n').split('\n');
    const cut = lines.findIndex((line) => IM_BOILERPLATE.some((head) => line.startsWith(head)));
    return (cut === -1 ? lines : lines.slice(0, cut)).join('\n');
  }
  if (provenance.startsWith('mail:')) {
    return body
      .split('\n')
      .filter((line) => line.startsWith('>'))
      .map((line) => line.replace(/^> ?/, ''))
      .join('\n');
  }
  return body;
}

const OWNER_LOOKBACK_ROWS = 10;

function recentOwnerRows(db: Db, threadId: string) {
  return db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, threadId),
        eq(chiefMessage.role, 'user'),
        or(isNull(chiefMessage.origin), eq(chiefMessage.origin, 'user')),
        notLike(chiefMessage.id, `${TRANSCRIPT_PROMPT_ROW_ID_PREFIX}%`),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
    .limit(OWNER_LOOKBACK_ROWS)
    .all();
}

function latestOwnerRow(db: Db, threadId: string) {
  return recentOwnerRows(db, threadId)[0];
}

const TASK_REQUEST_ENVELOPE_RE =
  /^【输入框选定项目：[^\n]*】|^开始任务 #\d+$|^编排请求：|^任务原文：/;

function withoutTaskRequestEnvelope(text: string): string {
  const kept = text
    .split('\n')
    .filter((line) => !line.startsWith('>') && !TASK_REQUEST_ENVELOPE_RE.test(line.trim()));
  return stripTurnContext(kept.join('\n'));
}

export function latestOwnerWordsOf(db: Db, threadId: string): string | null {
  for (const row of recentOwnerRows(db, threadId)) {
    const words = withoutTaskRequestEnvelope(ownerTextOf(row.content)).trim();
    if (words !== '') return words;
  }
  return null;
}

function ownerScriptOf(db: Db, threadId: string): string | null {
  const words = latestOwnerWordsOf(db, threadId);
  return words === null ? null : scriptLanguageOf(words);
}

function hasLettersOf(language: string, text: string): boolean {
  return REPLY_LANGUAGE_SCRIPTS.some(
    ([name, script]) =>
      (name === language || (language === 'Japanese' && name === 'Chinese')) &&
      (text.match(script)?.length ?? 0) > 0,
  );
}

function inScript(owner: string | null, text: string): boolean {
  const own = withoutQuotesAndLinks(text);
  if (owner === null || (own.match(LETTER)?.length ?? 0) === 0) return true;
  return owner === REPLY_LANGUAGE_GENERIC
    ? !REPLY_LANGUAGE_SCRIPTS.some(([name]) => hasLettersOf(name, own))
    : hasLettersOf(owner, own);
}

export function repliesInOwnerLanguage(
  db: Db,
  threadId: string,
  replies: readonly string[],
): string[] {
  const owner = ownerScriptOf(db, threadId);
  return replies.filter((reply) => inScript(owner, reply));
}

export function inOwnerLanguage(db: Db, threadId: string, text: string): boolean {
  return inScript(ownerScriptOf(db, threadId), text);
}

function definiteLanguageOf(words: string): string | null {
  const language = replyLanguageOf(words);
  return language === null || language === REPLY_LANGUAGE_GENERIC ? null : language;
}

function replyLanguageWords(db: Db, stepRow: StepRow, threadRow: ThreadRow): string {
  const prompt = stepRow.prompt ?? '';
  const provenance = turnProvenance(prompt);
  if (provenance !== null && (provenance.startsWith('im:') || provenance.startsWith('mail:'))) {
    return stripTurnContext(senderWordsOf(prompt, provenance));
  }
  try {
    const ownerId = (stepRow.ownerMessageIds ?? []).at(-1);
    if (ownerId !== undefined) {
      const row =
        db
          .select({ content: chiefMessage.content })
          .from(chiefMessage)
          .where(
            and(
              eq(chiefMessage.id, ownerId),
              eq(chiefMessage.threadId, threadRow.id),
              eq(chiefMessage.role, 'user'),
            ),
          )
          .get() ?? latestOwnerRow(db, threadRow.id);
      const words = stripTurnContext(ownerTextOf(row?.content));
      if (words.trim() !== '') return words;
    } else {
      const rows = recentOwnerRows(db, threadRow.id).map((row) =>
        withoutTaskRequestEnvelope(ownerTextOf(row.content)),
      );
      const spoken = rows.find((words) => definiteLanguageOf(words) !== null);
      const words = spoken ?? rows.find((text) => text.trim() !== '');
      if (words !== undefined) return words;
    }
  } catch {}
  return stripTurnContext(prompt);
}

function ownerWordsOfTurn(db: Db, stepRow: StepRow, threadRow: ThreadRow): string | null {
  if (parseChiefTrigger(stepRow.prompt) === 'user') return stepRow.prompt ?? '';
  if (!isOwnerTurn(stepRow)) return null;
  const ids = stepRow.ownerMessageIds ?? [];
  const rows = db
    .select({ id: chiefMessage.id, content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        inArray(chiefMessage.id, ids),
        eq(chiefMessage.threadId, threadRow.id),
        eq(chiefMessage.role, 'user'),
      ),
    )
    .all();
  return ids
    .map((id) => ownerTextOf(rows.find((row) => row.id === id)?.content))
    .filter((words) => words.trim() !== '')
    .join('\n');
}

function offlineOwnBrowserNote(deps: MachineDeps, threadRow: ThreadRow): string | null {
  if (!isOwner(deps.db, threadRow.userId)) return null;
  const hosts: { id: string; name: string }[] = [];
  if (hosts.length === 0) return null;
  if (hosts.some((row) => deps.machineHub.isConnected(row.id))) return null;
  return `Owner browser (${OWN_BROWSER_TOOL}): offline (${hosts.map((row) => row.name).join(', ')})`;
}

export function chiefTurnContext(
  deps: MachineDeps,
  stepRow: StepRow,
  threadRow: ThreadRow,
  agentId: string | null,
  continuedSessionId: string | null = null,
) {
  const ctx = chiefClaimContext(deps, threadRow.id);
  const trigger = parseChiefTrigger(stepRow.prompt);
  const systemPrompt = ctx?.systemPrompt ?? '';
  const ownerWords = ctx ? ownerWordsOfTurn(deps.db, stepRow, threadRow) : null;
  let routeSection = '';
  if (ownerWords !== null) {
    const hint = suggestSkillsForMessage(
      ownerWords,
      scanTeamSkills(deps).map((s) => ({
        id: s.id,
        name: s.name,
        description: s.description,
      })),
    );
    if (hint) routeSection = formatSkillRouteSection(hint);
  }
  const injected =
    agentId === null
      ? { memories: [] as { title: string; content: string }[], fileCount: 0 }
      : ctx && ctx.memoryOwner === agentId
        ? { memories: ctx.memories, fileCount: ctx.memoryFileCount }
        : (() => {
            const fresh = injectMemoryDocuments(deps.db, {
              agentId,
              teamId: threadRow.teamId,
              threadId: threadRow.id,
              projectId: null,
              recordUse: true,
            });
            return {
              memories: fresh.memories.map(({ title, content }) => ({ title, content })),
              fileCount: fresh.fileCount,
            };
          })();
  const rawMemories = [
    ...injected.memories,
    { title: '记忆文件', content: `${injected.fileCount} 个；用 memories 按需读取。` },
  ];
  const promptMemory = resolveSessionMemoryPrompt(threadRow.id, rawMemories, undefined, deps.db);
  const memories = [...promptMemory.prefixEntries, ...promptMemory.tailEntries];
  const project = projectTurnContextTraced(deps.db, {
    teamId: threadRow.teamId,
    agentId,
    projectId: stepScopeProjectId(stepRow),
    threadId: threadRow.id,
  });
  const recall =
    ownerWords !== null && agentId !== null
      ? recallMemorySection(
          deps.db,
          { agentId, teamId: threadRow.teamId, threadId: threadRow.id },
          stripTurnContext(ownerWords),
          [
            ...injected.memories.map((memory) => `${memory.title}\n${memory.content}`),
            ...(project === null ? [] : [project.text]),
          ],
        )
      : null;
  const scheduledStep = scheduleRowOfStep(deps.db, stepRow) !== undefined;
  const scheduleZone = ctx ? scheduleZoneOfStep(deps, stepRow) : null;
  const teamState = ctx ? coordinatorTurnState(deps, threadRow.teamId, threadRow.projectId) : null;
  const extraNotes = [
    scheduleZone === null ? null : `Schedule time zone: ${scheduleZone}`,
    scheduledStep
      ? 'Scheduled run policy: a schedule sent the message above, not the user, and the user is not waiting on this turn, so the rule to say what is happening before the first tool call does not apply here: write nothing before or between tool calls, since only your final reply reaches their thread. Do the work the message asks for now, with your tools, reading every source again; never reuse content from earlier in this thread. If it asks for something to be delivered (a report, digest, summary or reminder), your final reply is that deliverable alone, exactly in the format it asks for: no line before it and no note, question or explanation of your choices after it; if you cannot produce it, reply with one line saying what failed. If it asks you to check on work and nothing is failed, stalled, blocked or waiting on the user, call schedule_no_update and write nothing; report an actionable anomaly or a waiting needs_input task once via notify_user (do not open a duplicate ask_user card for an existing task question).'
      : null,
    ctx ? offlineOwnBrowserNote(deps, threadRow) : null,
  ].filter((note): note is string => note !== null);
  const turnState =
    teamState === null
      ? null
      : extraNotes.length === 0
        ? teamState
        : `${extraNotes.join('\n')}\n${teamState}`;
  const state =
    turnState === null
      ? ''
      : turnStateSection(deps, stepRow, threadRow, nowMs(), turnState, continuedSessionId);
  const replyLanguage = ctx
    ? replyLanguageOf(replyLanguageWords(deps.db, stepRow, threadRow))
    : null;
  const sections = [
    state,
    replyLanguage === null ? '' : `Reply language: ${replyLanguage}`,
    project?.text,
    routeSection,
    recall?.text ?? '',
  ].filter((part): part is string => !!part);
  const memoryTrace = {
    teamMemoryIds: ctx?.memoryIds ?? [],
    teamMemoriesOmitted: ctx?.memoriesOmitted ?? 0,
    projectMemoryIds: project?.memoryIds ?? [],
    projectMemoriesOmitted: project?.memoriesOmitted ?? 0,
    recalledMemoryIds: recall?.memoryIds ?? [],
  };
  const instruction =
    stepRow.prompt === null
      ? null
      : [stepRow.prompt, ...sections].filter((part) => part).join('\n\n');
  return {
    trigger,
    scheduled: scheduledStep,
    systemPrompt,
    memories,
    instruction,
    sections,
    memoryTrace,
    turnState,
  };
}

export function latestChiefMemoryUsage(_db: Db, _teamId: string) {
  // Per-turn memory traces lived in the dropped step side tables.
  return null;
}

function settleNotifiedReportTurn(deps: MachineDeps, stepRow: StepRow): void {
  const ref = reportRefOfPrompt(stepRow.prompt);
  if (ref === null || !reportRefCurrent(deps.db, ref)) return;
  const row = deps.db.select().from(todo).where(eq(todo.id, ref.todoId)).get();
  if (row === undefined || !isInfoOutput(row.output)) return;
  if (pendingWorkerQuestions(deps.db, ref.buildId).length > 0) return;
  if (!reportAnsweredIn(deps.db, ref.threadId, row)) return;
  const settled = setTodoPhase(
    deps,
    ref.todoId,
    'done',
    {},
    { silentSettleThreadId: ref.threadId },
  );
  if (settled !== null) insertGateAnnouncement(deps, ref.buildId, DONE_ANNOUNCEMENT, 'Coordinator');
}

export function finishCoordinatorTurn(
  deps: MachineDeps,
  stepRow: StepRow,
  outcome: MachineDoneBody,
  observation?: OtelObservation,
  {
    endedToReadMessage = false,
    assistantText,
  }: {
    endedToReadMessage?: boolean;
    assistantText?: string;
  } = {},
): void {
  const { db } = deps;
  // `schedule.lastRunStepId` is the live link written when the scheduler enqueued this turn.
  const scheduleId = scheduleRowOfStep(db, stepRow)?.id ?? null;
  try {
    const teamId = stepTeamId(deps, stepRow);
    if (teamId !== null)
      runAfterCommit(deps, 'sealCoordinatorTurnSnapshot', () =>
        sealCoordinatorTurnSnapshot(db, stepRow, teamId, outcome.status, nowMs()),
      );
  } catch {}
  const provenance = turnProvenance(stepRow.prompt);
  const reportedSessionId =
    provenance?.startsWith('mail:') === true || provenance?.startsWith('im:') === true
      ? undefined
      : outcome.sessionId;
  const failureMessage = outcome.errorMessage?.trim()
    ? outcome.errorMessage
    : 'Coordinator turn failed without a reported reason';
  // Turn status lived on the dropped step row; the live input/session seam owns
  // turn completion now, so nothing is persisted here.
  void failureMessage;
  clearRelayResponsiveness(db, stepRow.id);
  if (outcome.status === 'stopped' && !endedToReadMessage) recordChiefStop(deps, stepRow);
  publishStepStatus(deps, stepRow.id);
  const runtime = stepRuntimeFor(null);
  if (outcome.status === 'success') convertProviderSchedules(deps, stepRow, runtime, nowMs());
  cancelPendingQuestions(deps, stepRow.buildId, CHIEF_TURN_END_REASON, {
    includeParked: outcome.status === 'stopped',
  });
  const threadRow = db
    .select({ teamId: chiefThread.teamId, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  void threadRow;
  const switchedProvider = false;
  finishChiefTurn(
    deps,
    stepRow.buildId,
    { ...outcome, sessionId: switchedProvider ? '' : reportedSessionId },
    runtime,
  );
  const orchestratedTodoId = orchestratedTodoIdOf(stepRow.prompt);
  if (orchestratedTodoId !== null) {
    const orchestratedTodo = getTodo({ db }, orchestratedTodoId);
    if (orchestratedTodo?.phase === 'todo') {
      deps.hub.publishTodoDoc(orchestratedTodo.teamId, orchestratedTodo);
    }
  }
  if (scheduleId !== null) {
    finishScheduledStep(
      { db: deps.db, hub: deps.hub, user: deps.user, vapidKeys: deps.vapidKeys },
      stepRow,
      outcome.status === 'success'
        ? { status: 'completed' }
        : outcome.status === 'stopped'
          ? { status: 'stopped' }
          : { status: 'failed', error: outcome.errorMessage ?? 'Coordinator turn failed' },
      { ...(assistantText !== undefined ? { assistantText } : {}) },
    );
  }
  settleMemoryEditTurn(
    db,
    stepRow,
    outcome.status === 'success' ? 'success' : outcome.status === 'stopped' ? 'stopped' : 'failed',
    outcome.errorMessage ?? undefined,
  );
  if (outcome.status === 'success') settleNotifiedReportTurn(deps, stepRow);
  if (outcome.status === 'success') promoteSilentResultReply(deps, stepRow);
  if (outcome.status === 'success' && scheduleId === null)
    notifyChiefTurn(
      deps,
      stepRow.buildId,
      stepRow.prompt,
      steeredMessageScopes(deps.db, stepRow).length > 0,
    );
  if (outcome.status === 'failed') recoverGateWake(deps, stepRow);
  if (outcome.status === 'failed') {
    upsertChiefRow(deps, {
      id: `chief-err-${stepRow.id}`,
      threadId: stepRow.buildId,
      projectId: stepScopeProjectId(stepRow),
      role: 'system',
      content: JSON.stringify({
        kind: CHIEF_TURN_ERROR_KIND,
        message: outcome.errorMessage?.trim()
          ? outcome.errorMessage
          : 'Coordinator turn failed without a reported reason',
        ...turnErrorFacts(deps, stepRow, {
          ...(outcome.failureCode !== undefined ? { code: outcome.failureCode } : {}),
          ...(outcome.failureDetail !== undefined ? { detail: outcome.failureDetail } : {}),
        }),
      }),
      createdAt: nowMs(),
    });
  }
  runAfterCommit(deps, 'imTurnFinished', () => imTurnFinished(stepRow, deps.db));
  runAfterCommit(deps, 'emitRuntimeStepSpan', () =>
    emitRuntimeStepSpan(db, stepRow.id, process.env, observation),
  );
  if (outcome.status === 'success') {
    runAfterCommit(deps, 'emitLangfuseScore', () =>
      emitLangfuseScore({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: stepRow.buildId, stepId: stepRow.id }),
        name: 'turn_completed',
        value: 1,
      }),
    );
  } else if (outcome.status === 'stopped' && !endedToReadMessage) {
    runAfterCommit(deps, 'emitLangfuseScore', () =>
      emitLangfuseScore({
        traceId: otlpTraceIdOfStep({ kind: 'chief', buildId: stepRow.buildId, stepId: stepRow.id }),
        name: 'user_interrupt',
        value: 0,
        ...(outcome.errorMessage ? { comment: outcome.errorMessage } : {}),
      }),
    );
  }
}

function turnErrorFacts(
  deps: MachineDeps,
  stepRow: StepRow,
  failure: { code?: StepFailureCode; detail?: StepFailureDetail } = {},
) {
  const code = stepRow.failureCode ?? failure.code;
  const elapsed =
    stepRow.claimedAt === null ? {} : { elapsedMs: Math.max(0, nowMs() - stepRow.claimedAt) };
  const failureFacts = {
    ...(code === undefined ? {} : { failureCode: code }),
    ...(code === 'workspace_busy' && failure.detail?.timeoutMs !== undefined
      ? { waitMs: failure.detail.timeoutMs }
      : {}),
  };
  const teamId = stepTeamId(deps, stepRow);
  if (teamId === null) return { ...elapsed, ...failureFacts };
  const projectId =
    deps.db
      .select({ projectId: chiefThread.projectId })
      .from(chiefThread)
      .where(eq(chiefThread.id, stepRow.buildId))
      .get()?.projectId ?? null;
  const profile = coordinatorProfile(deps.db, teamId, projectId, stepRow.buildId);
  const ran = ranModel(profile, { ranModel: null, fallback: null });
  if (ran.provider === null) return { ...elapsed, ...failureFacts };
  const row = deps.db
    .select({ id: provider.id, label: provider.label, models: provider.models })
    .from(provider)
    .where(and(eq(provider.teamId, teamId), eq(provider.providerId, ran.provider)))
    .get();
  const modelId = ran.modelId ?? null;
  return {
    ...elapsed,
    ...failureFacts,
    ...(row === undefined ? {} : { providerId: row.id }),
    provider: row?.label ?? ran.provider,
    ...(modelId === null
      ? {}
      : { model: row?.models.find((m) => m.id === modelId)?.name || modelId }),
  };
}

export function recordStepUsage(
  deps: MachineDeps,
  stepRow: StepRow,
  usage: readonly ModelUsage[],
): void {
  const { db } = deps;
  const usageTeamId = stepTeamId(deps, stepRow);
  const mirrorsTurnUsage =
    coordinatorRunsOnPi() && stepRow.kind === 'chief' && isChiefConversation(stepRow.buildId);
  db.transaction((tx) => {
    for (const u of usage) {
      const prior = db
        .select()
        .from(tokenUsage)
        .where(and(eq(tokenUsage.buildId, stepRow.buildId), eq(tokenUsage.model, u.model)))
        .get();
      const tokens = {
        input: (prior?.input ?? 0) + u.input,
        output: (prior?.output ?? 0) + u.output,
        cacheRead: (prior?.cacheRead ?? 0) + u.cacheRead,
        cacheWrite: (prior?.cacheWrite ?? 0) + u.cacheWrite,
      };
      const rates = ratesForModel(db, usageTeamId, u.model);
      const reported = u.cost;
      const cost = rates
        ? costFromRates(tokens, rates)
        : reported !== undefined &&
            (reported.input !== 0 ||
              reported.output !== 0 ||
              reported.cacheRead !== 0 ||
              reported.cacheWrite !== 0 ||
              reported.total !== 0)
          ? {
              costInput: (prior?.costInput ?? 0) + reported.input,
              costOutput: (prior?.costOutput ?? 0) + reported.output,
              costCacheRead: (prior?.costCacheRead ?? 0) + reported.cacheRead,
              costCacheWrite: (prior?.costCacheWrite ?? 0) + reported.cacheWrite,
              costTotal: (prior?.costTotal ?? 0) + reported.total,
            }
          : null;
      const counted =
        tokens.input !== 0 ||
        tokens.output !== 0 ||
        tokens.cacheRead !== 0 ||
        tokens.cacheWrite !== 0;
      if (counted || cost !== null) {
        tx.insert(tokenUsage)
          .values({
            buildId: stepRow.buildId,
            model: u.model,
            ...tokens,
            costInput: cost?.costInput ?? null,
            costOutput: cost?.costOutput ?? null,
            costCacheRead: cost?.costCacheRead ?? null,
            costCacheWrite: cost?.costCacheWrite ?? null,
            costTotal: cost?.costTotal ?? null,
          })
          .onConflictDoUpdate({
            target: [tokenUsage.buildId, tokenUsage.model],
            set: cost === null ? tokens : { ...tokens, ...cost },
          })
          .run();
      }
      if (mirrorsTurnUsage) {
        tx.insert(chiefTurnUsage)
          .values({
            stepId: stepRow.id,
            threadId: stepRow.buildId,
            model: u.model,
            input: u.input,
            output: u.output,
            cacheRead: u.cacheRead,
            cacheWrite: u.cacheWrite,
            cacheWrite1h: u.cacheWrite1h ?? 0,
            ttftMs: u.ttftMs ?? null,
            contextTokens: u.contextTokens ?? null,
            contextWindow: u.contextWindow ?? null,
            compactAt: u.compactAt ?? null,
            createdAt: nowMs(),
            firstReportAt: nowMs(),
          })
          .onConflictDoUpdate({
            target: [chiefTurnUsage.stepId, chiefTurnUsage.model],
            set: {
              input: sql`${chiefTurnUsage.input} + ${u.input}`,
              output: sql`${chiefTurnUsage.output} + ${u.output}`,
              cacheRead: sql`${chiefTurnUsage.cacheRead} + ${u.cacheRead}`,
              cacheWrite: sql`${chiefTurnUsage.cacheWrite} + ${u.cacheWrite}`,
              cacheWrite1h: sql`${chiefTurnUsage.cacheWrite1h} + ${u.cacheWrite1h ?? 0}`,
              ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${u.ttftMs ?? null})`,
              createdAt: nowMs(),
              ...(u.contextTokens !== undefined
                ? {
                    contextTokens: u.contextTokens,
                    contextWindow: u.contextWindow ?? null,
                    compactAt: u.compactAt ?? null,
                  }
                : {}),
            },
          })
          .run();
      }
      // Per-step usage rows lived in the dropped step side tables; live usage is
      // recorded on `token_usage` and `chief_turn_usage` above.
    }
  });
}

export function recordReusedInstructions(_db: Db, _stepId: string, _sentBy: string): void {
  // Memory traces lived in the dropped step side tables.
}
