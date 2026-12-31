import {
  isContextOverflowError,
  isStandaloneQuotaNoticeText,
  outputLimitStop,
  type RawEvent,
} from '@cairn/oar-runtime';
import {
  classifyQuietNoop,
  createRepliesTailReader,
  isAcpHistoryOnlySessionError,
  type StepActivity,
} from '@cairn/shared';
import { otlpTraceIdOfStep } from '@cairn/shared/otel';
import { and, asc, eq, sql } from 'drizzle-orm';
import { noteModelFailure } from '../../../accounts/providers/model-liveness.js';
import {
  isQuotaOrRateLimitError,
  quotaResetsAtOf,
} from '../../../accounts/providers/quota-classifier.js';
import { chiefMessage, chiefTurnUsage, coordinatorInput } from '../../../db/schema.js';
import { HttpError } from '../../../lib/errors.js';
import { newRecordId, nowMs } from '../../../lib/ids.js';
import { markSessionMemoryDelivered } from '../../../memory/memory-prefix-cache.js';
import { COORDINATOR_MEMORY_FLUSH_PROMPT } from '../../../prompts/coordinator.js';
import { writeTurnLockFile } from '../../../runtime/oar/oar-pi-turn-lock-extension.js';
import {
  type CoordinatorTurnSpanRecord,
  emitCoordinatorTurnSpans,
  emitLangfuseScore,
} from '../../../system/runtime-otel.js';
import { recordTurnInjection } from '../context-inspection.js';
import { settleCoordinatorQuotaFailure } from '../coordinator-account-switch.js';
import {
  consumeCoordinatorInput,
  formatCoalescedUserMessages,
  inputRequestId,
} from '../coordinator-inputs.js';
import { buildMessageTokenUsage } from '../coordinator-rows.js';
import { upsertChiefMessage } from '../coordinator-store.js';
import { normalizeTeamCoordinatorTaskLinks } from '../coordinator-task-links.js';
import { coordinatorHarnessKey } from '../left-harness-sessions.js';
import {
  type ExtractedProviderFailure,
  extractProviderFailureFromError,
  recordCoordinatorProviderFailure,
} from '../oar-coordinator-runtime.js';
import { restrictedTurnKind } from '../report-turn.js';
import { noteHandoffOwed, threadAccountId } from '../thread-account.js';
import { classifyTtftBucket } from '../ttft-metrics.js';
import { readTurnOutcome } from '../turn-outcome.js';
import { createAskUserProgressTracker, resolveHotHoldRecoveryPrompt } from './ask-user-recovery.js';
import {
  applyReadyShadowSwap,
  compactAfterOverflow,
  scheduleBackgroundCompaction,
  schedulePreTtlIdleCompaction,
} from './compaction.js';
import { useModelChangeSummary } from './model-change-summary.js';
import { buildNativeToolAuditCard, isNativeNonMcpToolCall } from './native-tool-audit.js';
import { promptWaitingForRuntimeIdle } from './prompt-busy-retry.js';
import {
  composeTurnPrompt,
  coordinatorAccountsExhaustedMessage,
  formatTurnPrompt,
  isThinkingSignatureMismatchError,
} from './prompts.js';
import {
  clearBackgroundCompactionTimer,
  clearIdleCompactionTimer,
  moveThreadToAccount,
  recordCoordinatorUsage,
  reopenFreshSession,
  selectAccount,
} from './session-lifecycle.js';
import type {
  CoordinatorTurnInput,
  CoordinatorTurnResult,
  ManagedThreadSession,
  SupervisorState,
} from './types.js';

const SHORT_OPENING_ZH_PREFIXES = [
  '先帮你',
  '没问题',
  '好的',
  '收到',
  '明白',
  '了解',
  '当然',
  '我来',
  '我先',
  '马上',
  '稍等',
  '正在',
  '让我',
  '帮你',
  '好',
  '嗯',
  '行',
] as const;

const SHORT_OPENING_ZH_TOKENS = [
  '确认一下',
  '处理一下',
  '核实一下',
  '试一下',
  '看一下',
  '查一下',
  '搜一下',
  '马上',
  '立刻',
  '正在',
  '帮你',
  '给您',
  '为你',
  '检查',
  '确认',
  '处理',
  '安排',
  '跟进',
  '试试',
  '看看',
  '查查',
  '我',
  '先',
  '来',
  '去',
  '查',
  '看',
  '找',
] as const;

const SHORT_OPENING_ZH_SEP_RE = /^[，,、。！!：:\s]+/u;
const SHORT_OPENING_ZH_TRAIL_RE = /^[，,、。！!：:….\s]*$/u;
const SHORT_OPENING_EN_RE =
  /^(?:sure|ok|okay|got it|understood|alright|all right|let me|i(?:'ll| will| am going to)|checking|looking|one moment|hang on|hold on|just a sec|on it)\b[^.!?\n]{0,45}[.!?:…\s]*$/i;

function matchesShortOpeningZh(text: string): boolean {
  const prefix = SHORT_OPENING_ZH_PREFIXES.find((candidate) => text.startsWith(candidate));
  if (prefix === undefined) return false;
  let pos = prefix.length;
  const sep = SHORT_OPENING_ZH_SEP_RE.exec(text.slice(pos));
  if (sep !== null) pos += sep[0].length;
  while (pos < text.length) {
    const rest = text.slice(pos);
    const token = SHORT_OPENING_ZH_TOKENS.find((candidate) => rest.startsWith(candidate));
    if (token === undefined) break;
    pos += token.length;
  }
  return SHORT_OPENING_ZH_TRAIL_RE.test(text.slice(pos));
}

export function isShortNonSubstantiveOpeningDraft(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.length === 0 || trimmed.length > 60) return false;
  if (/[\r\n`]/.test(trimmed) || trimmed.includes('](')) return false;
  return matchesShortOpeningZh(trimmed) || SHORT_OPENING_EN_RE.test(trimmed);
}

export async function executeTurn(
  state: SupervisorState,
  managed: ManagedThreadSession,
  input: CoordinatorTurnInput,
  timing?: { readonly coldOpen: boolean; readonly sessionOpenMs: number },
): Promise<CoordinatorTurnResult> {
  clearIdleCompactionTimer(state, managed);
  clearBackgroundCompactionTimer(state, managed);
  let suppressTextStream = input.suppressTextStream === true;
  const promptText = formatTurnPrompt(input);
  const provider = input.provider ?? managed.runtime;
  const credentialFingerprint = input.credentialFingerprint ?? `${input.teamId}:${provider}`;
  const recordFailure = (evidence: ExtractedProviderFailure): void => {
    noteModelFailure({ teamId: input.teamId, provider, modelId: managed.model }, evidence);
    if (state.deps.stateMachine === undefined) return;
    recordCoordinatorProviderFailure({
      stateMachine: state.deps.stateMachine,
      provider,
      credentialFingerprint,
      evidence,
    });
  };
  let assistantText = '';
  const repliesTail = createRepliesTailReader();
  const sealedSegments: string[] = [];
  let segmentIndex = 0;
  let maxSealedAt: number | null = null;
  let minNextCreatedAt = 0;
  let sawToolCall = false;
  const askUserProgress = createAskUserProgressTracker();
  let pendingParagraphBreak = false;
  let lastActivityKey: string | null = null;
  const activeTools = new Map<string, string>();
  let terminalStatus: 'completed' | 'failed' | 'aborted' | undefined;
  let terminalError: string | undefined;
  let interruptDeliveriesInFlight = 0;
  let interruptAbortedPreSteerTurn = false;
  let suppressPreCutDeltas = false;
  let discardUnshownOnAbort = false;
  let unansweredPrompts: string[] =
    input.kind === 'user' && promptText.trim() !== '' ? [promptText] : [];
  let heldSinceCut: RawEvent[] | null = null;
  const interruptReplacementRef: {
    current: {
      promptText: string;
      startedAt: number;
      madeProgress: boolean;
      retried: boolean;
    } | null;
  } = { current: null };
  let retrySpuriousInterruptAbortPrompt: string | null = null;

  const activityStepId = input.messageId ?? managed.threadId;
  const turnSegmentPrefix = input.messageId ?? `${managed.threadId}-${newRecordId()}`;
  const normalizeActivityTool = (raw: string): string => {
    const stripped = raw
      .replace(/^mcp__(?:(?!__).)+__/i, '')
      .replace(/^cairn:/i, '')
      .trim();
    return stripped === '' ? raw : stripped;
  };
  const isHarnessInlineQuestionTool = (raw: string): boolean => {
    if (/^mcp__/i.test(raw)) return false;
    const normalized = normalizeActivityTool(raw).toLowerCase();
    return normalized === 'ask_question' || normalized === 'askuserquestion';
  };
  const publishActivity = (
    phase: StepActivity['phase'],
    tool?: string,
    resetLive = false,
  ): void => {
    if (suppressTextStream) return;
    const key = `${phase}:${tool ?? ''}`;
    if (!resetLive && lastActivityKey === key) return;
    lastActivityKey = key;
    state.deps.convHub?.publishActivity(managed.threadId, {
      stepId: activityStepId,
      phase,
      ...(tool !== undefined ? { tool } : {}),
      ...(resetLive ? { resetLive: true } : {}),
      at: Date.now(),
    });
  };
  const shouldSuppressNonUserFragment = (trimmed: string): boolean =>
    input.kind !== 'user' &&
    (!/[\p{L}\p{N}]/u.test(trimmed) ||
      classifyQuietNoop({ text: trimmed, isDirectUserTurn: false }).suppress);
  const syncNativeToolAudit = (entry: {
    id: string;
    name: string;
    arguments: unknown;
    inputText: string;
    result: unknown;
    isError: boolean;
    startAt: number;
    endAt: number;
  }): void => {
    if (managed.runtime !== 'acp') return;
    if (
      !isNativeNonMcpToolCall({
        callId: entry.id,
        toolName: entry.name,
        isInlineQuestionTool: isHarnessInlineQuestionTool,
      })
    ) {
      return;
    }
    try {
      const card = buildNativeToolAuditCard(entry);
      const stored = upsertChiefMessage(state.deps.db, {
        id: card.messageId,
        threadId: managed.threadId,
        role: 'assistant',
        content: card.content,
        createdAt: card.createdAt,
        projectId: input.projectId ?? null,
      });
      state.deps.convHub?.publishMessage(managed.threadId, stored);
    } catch (err) {
      state.deps.logger?.warn?.(
        { threadId: managed.threadId, toolName: entry.name, err },
        'failed to persist native ACP tool audit card',
      );
    }
  };
  const sealInterimText = (createdAt: number, idSuffix: string): boolean => {
    if (suppressTextStream) return false;
    const trimmed = assistantText.trim();
    if (trimmed === '') return false;
    if (shouldSuppressNonUserFragment(trimmed)) {
      assistantText = '';
      sawToolCall = false;
      pendingParagraphBreak = false;
      lastActivityKey = null;
      publishActivity('awaiting_model', undefined, true);
      return false;
    }
    const sealedId = `chief-msg-${turnSegmentPrefix}-${idSuffix}`;
    const sealedText = normalizeTeamCoordinatorTaskLinks(
      state.deps.db,
      managed.teamId,
      trimmed,
      input.projectId ?? managed.projectId,
    );
    const sealedContent = [{ type: 'text', text: sealedText }];
    state.deps.db
      .insert(chiefMessage)
      .values({
        id: sealedId,
        threadId: managed.threadId,
        role: 'assistant',
        content: sealedContent,
        createdAt,
        projectId: input.projectId ?? null,
      })
      .onConflictDoNothing()
      .run();
    state.deps.convHub?.publishMessage(managed.threadId, {
      id: sealedId,
      role: 'assistant',
      content: sealedContent,
      createdAt,
      projectId: input.projectId ?? null,
    });
    sealedSegments.push(sealedText);
    maxSealedAt = maxSealedAt === null ? createdAt : Math.max(maxSealedAt, createdAt);
    minNextCreatedAt = Math.max(minNextCreatedAt, createdAt);
    assistantText = '';
    sawToolCall = false;
    askUserProgress.reset();
    pendingParagraphBreak = false;
    lastActivityKey = null;
    return true;
  };

  let turnStartAt = Date.now();
  const compactingAtTurnStart =
    managed.compactDue || managed.shadowCompactDue || managed.shadowCompaction !== null;
  let firstTokenAt: number | undefined;
  let firstTextAt: number | undefined;
  let recordedTtft = false;
  let turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const toolOrder: string[] = [];
  const toolCalls = new Map<
    string,
    {
      id: string;
      name: string;
      arguments: unknown;
      inputText: string;
      result: unknown;
      isError: boolean;
      startAt: number;
      endAt: number;
    }
  >();

  let resolveDone!: () => void;
  let done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });
  const resetTurn = (): void => {
    repliesTail.reset();
    assistantText = '';
    sealedSegments.length = 0;
    segmentIndex = 0;
    maxSealedAt = null;
    minNextCreatedAt = 0;
    sawToolCall = false;
    pendingParagraphBreak = false;
    lastActivityKey = null;
    activeTools.clear();
    terminalStatus = undefined;
    terminalError = undefined;
    interruptDeliveriesInFlight = 0;
    interruptAbortedPreSteerTurn = false;
    suppressPreCutDeltas = false;
    discardUnshownOnAbort = false;
    heldSinceCut = null;
    interruptReplacementRef.current = null;
    retrySpuriousInterruptAbortPrompt = null;
    turnStartAt = Date.now();
    firstTokenAt = undefined;
    firstTextAt = undefined;
    recordedTtft = false;
    turnUsage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    toolOrder.length = 0;
    toolCalls.clear();
    done = new Promise<void>((resolve) => {
      resolveDone = resolve;
    });
  };

  const onRaw = (record: RawEvent): void => {
    if (heldSinceCut !== null) {
      heldSinceCut.push(record);
      return;
    }
    const outputLimitReason = outputLimitStop(record);
    if (outputLimitReason !== undefined) {
      terminalStatus ??= 'failed';
      terminalError ??= outputLimitReason;
      resolveDone();
      void managed.live.abort().catch(() => undefined);
      return;
    }
    if (record.kind === 'frame' && record.agentPath.length === 0) {
      for (const event of record.body.events) {
        if (event.kind === 'text_delta') {
          if (interruptReplacementRef.current !== null) {
            interruptReplacementRef.current.madeProgress = true;
          }
          const now = Date.now();
          firstTokenAt ??= now;
          firstTextAt ??= now;
          if (sawToolCall && suppressTextStream) {
            assistantText = '';
            sawToolCall = false;
          }
          let delta = repliesTail.push(event.text);
          if (delta === '') continue;
          if (assistantText === '') {
            delta = delta.replace(/^(?:\r?\n)+/, '');
            if (delta === '') continue;
          } else if (pendingParagraphBreak) {
            const cleaned = delta.replace(/^(?:\r?\n)+/, '');
            if (cleaned === '') continue;
            delta = `\n\n${cleaned}`;
            pendingParagraphBreak = false;
          }
          publishActivity('responding');
          assistantText += delta;
          if (!suppressTextStream && !suppressPreCutDeltas) {
            state.deps.convHub?.publishTextDelta(managed.threadId, delta);
          }
        } else if (event.kind === 'tool_call_started') {
          if (interruptReplacementRef.current !== null) {
            interruptReplacementRef.current.madeProgress = true;
          }
          assistantText += repliesTail.flush();
          repliesTail.reset();
          if (isHarnessInlineQuestionTool(event.tool)) {
            if (assistantText.trim() !== '') {
              assistantText = assistantText.replace(/(?:\r?\n)+$/, '');
              pendingParagraphBreak = true;
            }
          } else {
            if (sealInterimText(Math.max(nowMs(), minNextCreatedAt), `seg-${segmentIndex}`)) {
              segmentIndex += 1;
            }
            pendingParagraphBreak = false;
          }
          sawToolCall = true;
          const toolName = normalizeActivityTool(event.tool);
          activeTools.set(event.callId, toolName);
          askUserProgress.onToolStarted(toolName);
          publishActivity('tool', toolName);
          const now = Date.now();
          const existing = toolCalls.get(event.callId);
          state.subdirAgentsTracker.recordToolCall(
            managed.threadId,
            managed.cwd,
            toolName,
            'input' in event ? Reflect.get(event, 'input') : undefined,
          );
          if (existing === undefined) {
            toolCalls.set(event.callId, {
              id: event.callId,
              name: toolName,
              arguments: 'input' in event ? (event as { input?: unknown }).input : undefined,
              inputText: '',
              result: undefined,
              isError: false,
              startAt: now,
              endAt: now,
            });
            toolOrder.push(event.callId);
          }
          const startedEntry = toolCalls.get(event.callId);
          if (startedEntry !== undefined) syncNativeToolAudit(startedEntry);
        } else if (event.kind === 'tool_call_input_delta') {
          const entry = toolCalls.get(event.callId);
          if (entry !== undefined && typeof event.delta === 'string') {
            entry.inputText += event.delta;
          }
        } else if (event.kind === 'tool_call_input') {
          const entry = toolCalls.get(event.callId);
          if (entry !== undefined) {
            entry.arguments = event.input;
            state.subdirAgentsTracker.recordToolCall(
              managed.threadId,
              managed.cwd,
              entry.name,
              event.input,
            );
          }
        } else if (event.kind === 'tool_call_ended') {
          sawToolCall = true;
          activeTools.delete(event.callId);
          const entry = toolCalls.get(event.callId);
          if (entry !== undefined) {
            entry.endAt = Math.max(entry.startAt, Date.now());
            entry.result =
              'content' in event && event.content !== undefined
                ? event.content
                : 'output' in event
                  ? (event as { output?: unknown }).output
                  : event.result;
            entry.isError =
              event.result === 'failed' ||
              ('exitCode' in event && typeof event.exitCode === 'number' && event.exitCode !== 0);
            syncNativeToolAudit(entry);
            askUserProgress.onToolEnded(entry.name, sealedSegments.length, assistantText.length);
          }
          const remainingTool = [...activeTools.values()].at(-1);
          if (remainingTool !== undefined) {
            publishActivity('tool', remainingTool);
          } else {
            publishActivity('awaiting_model');
          }
        } else if (event.kind === 'retry') {
          assistantText = '';
          repliesTail.reset();
          pendingParagraphBreak = false;
          publishActivity('awaiting_model', undefined, true);
        } else if (event.kind === 'reasoning') {
          if (interruptReplacementRef.current !== null) {
            interruptReplacementRef.current.madeProgress = true;
          }
          firstTokenAt ??= Date.now();
          publishActivity('thinking');
          if (!suppressTextStream && event.content.kind === 'text') {
            state.deps.convHub?.publishThinkingDelta(managed.threadId, event.content.text);
          }
        } else if (event.kind === 'usage') {
          const ttftMs =
            firstTokenAt !== undefined ? Math.max(0, firstTokenAt - turnStartAt) : null;
          if (ttftMs !== null) recordedTtft = true;
          const delta = recordCoordinatorUsage(state, managed, input, event.usage, ttftMs);
          if (delta !== null) {
            turnUsage = {
              input: turnUsage.input + delta.input,
              output: turnUsage.output + delta.output,
              cacheRead: turnUsage.cacheRead + delta.cacheRead,
              cacheWrite: turnUsage.cacheWrite + delta.cacheWrite,
            };
          }
        } else if (event.kind === 'turn_ended') {
          assistantText += repliesTail.flush();
          const trimmedAssistant = assistantText.trim();
          if (
            trimmedAssistant !== '' &&
            ((suppressTextStream && sawToolCall && /[；;：:，,、]\s*$/.test(trimmedAssistant)) ||
              (input.kind !== 'user' && !/[\p{L}\p{N}]/u.test(trimmedAssistant)))
          ) {
            assistantText = '';
          }
          if (event.outcome.kind === 'aborted' && !turnAbortController.signal.aborted) {
            if (interruptDeliveriesInFlight > 0) {
              interruptAbortedPreSteerTurn = true;
              heldSinceCut = [];
              repliesTail.reset();
              activeTools.clear();
              if (discardUnshownOnAbort) {
                assistantText = '';
                sawToolCall = false;
                pendingParagraphBreak = false;
                lastActivityKey = null;
                publishActivity('awaiting_model', undefined, true);
              }
              continue;
            }
            if (
              interruptReplacementRef.current !== null &&
              !interruptReplacementRef.current.madeProgress &&
              !interruptReplacementRef.current.retried &&
              Date.now() - interruptReplacementRef.current.startedAt < 2_000
            ) {
              interruptReplacementRef.current.retried = true;
              retrySpuriousInterruptAbortPrompt = interruptReplacementRef.current.promptText;
              activeTools.clear();
              resolveDone();
              continue;
            }
          }
          if (event.outcome.kind === 'completed') {
            terminalStatus ??= 'completed';
          } else if (event.outcome.kind === 'aborted') {
            terminalStatus ??= 'aborted';
          } else {
            if (assistantText.trim() !== '' && isStandaloneQuotaNoticeText(assistantText)) {
              assistantText = '';
            }
            terminalStatus ??= 'failed';
            terminalError ??= `${event.outcome.failure}: ${event.outcome.reason}`;
          }
          resolveDone();
        } else if (event.kind === 'input_dropped' && interruptDeliveriesInFlight === 0) {
          terminalStatus ??= 'failed';
          terminalError ??= event.reason;
          resolveDone();
        }
      }
    } else if (record.kind === 'response') {
      if (record.body.kind === 'rejected') {
        terminalStatus ??= 'failed';
        terminalError ??= `${record.body.code}: ${record.body.reason}`;
        resolveDone();
      } else if (record.body.kind === 'exited' || record.body.kind === 'released') {
        terminalStatus ??= 'failed';
        terminalError ??= record.body.reason ?? `runtime ${record.body.kind}`;
        resolveDone();
      }
    }
  };

  let quotaFailure: ExtractedProviderFailure | undefined;
  const onFailure = (evidence: ExtractedProviderFailure): void => {
    if (isQuotaOrRateLimitError(evidence)) quotaFailure = evidence;
    if (
      isThinkingSignatureMismatchError(evidence.reason ?? undefined) ||
      isContextOverflowError(evidence.reason ?? undefined)
    ) {
      return;
    }
    recordFailure(evidence);
  };

  managed.rawEventListeners.add(onRaw);
  managed.providerFailureListeners.add(onFailure);

  const turnAbortController = new AbortController();
  managed.turnAbortControllerRef.current = turnAbortController;
  managed.inFlight = {
    messageId: input.messageId,
    abort: (reason) => {
      turnAbortController.abort(reason);
      if (terminalStatus === undefined) {
        terminalStatus = 'aborted';
        terminalError = reason;
        resolveDone();
      }
    },
    sealPreSteerText: (createdAt, steerId) => sealInterimText(createdAt, `steer-${steerId}`),
    unsuppressStream: () => {
      if (!suppressTextStream) return;
      suppressTextStream = false;
      repliesTail.reset();
      assistantText = '';
      sawToolCall = false;
      pendingParagraphBreak = false;
      lastActivityKey = null;
    },
    maxSealedAt: () => maxSealedAt,
    noteMinNextCreatedAt: (at) => {
      minNextCreatedAt = Math.max(minNextCreatedAt, at);
    },
    refreshActivity: () => {
      lastActivityKey = null;
      const activeTool = [...activeTools.values()].at(-1);
      if (activeTool !== undefined) publishActivity('tool', activeTool);
      else publishActivity('awaiting_model');
    },
    replayHeldSinceCut: () => {
      const held = heldSinceCut;
      heldSinceCut = null;
      for (const record of held ?? []) onRaw(record);
    },
    hasVisibleOutput: () => {
      if (sealedSegments.length > 0) return true;
      const trimmed = assistantText.trim();
      if (trimmed.length === 0) return false;
      if (!sawToolCall && isShortNonSubstantiveOpeningDraft(trimmed)) return false;
      return true;
    },
    unansweredUserPrompts: () => unansweredPrompts,
    beginInterruptDelivery: (opts) => {
      interruptDeliveriesInFlight += 1;
      if (opts?.cutsIn === true) suppressPreCutDeltas = true;
      if (opts?.coalesceUnshown === true) discardUnshownOnAbort = true;
    },
    endInterruptDelivery: (outcome) => {
      interruptDeliveriesInFlight = Math.max(0, interruptDeliveriesInFlight - 1);
      if (interruptDeliveriesInFlight === 0) {
        suppressPreCutDeltas = false;
        discardUnshownOnAbort = false;
      }
      if (outcome.landed === 'prompted' || outcome.landed === 'steered') {
        if (outcome.coalescedPrompts !== undefined) {
          unansweredPrompts = [...outcome.coalescedPrompts];
        }
      }
      if (outcome.landed === 'prompted') {
        interruptAbortedPreSteerTurn = false;
        terminalStatus = undefined;
        terminalError = undefined;
        interruptReplacementRef.current = {
          promptText: outcome.promptText ?? '',
          startedAt: Date.now(),
          madeProgress: false,
          retried: false,
        };
      } else if (
        interruptDeliveriesInFlight === 0 &&
        interruptAbortedPreSteerTurn &&
        outcome.landed === 'rejected' &&
        !turnAbortController.signal.aborted
      ) {
        interruptAbortedPreSteerTurn = false;
        terminalStatus ??= 'failed';
        terminalError ??= 'interrupt steer delivery rejected after abort';
        resolveDone();
      }
    },
  };
  const activeOpening = state.openingTurns.get(managed.threadId);
  if (activeOpening !== undefined) {
    state.openingTurns.delete(managed.threadId);
    activeOpening.resolveDone();
  }
  const ownerMessageIds = input.ownerMessageIds ?? [];
  managed.turnPromptRef.current = input.prompt;
  managed.turnOwnerMessageIdsRef.current = ownerMessageIds;
  managed.turnIdRef.current = input.messageId ?? `${managed.threadId}-${newRecordId()}`;
  managed.turnProjectIdRef.current = input.projectId ?? managed.projectId ?? null;
  const restricted = restrictedTurnKind(state.deps.db, input.prompt);
  if (managed.turnLockFile !== undefined) {
    writeTurnLockFile(managed.turnLockFile, restricted !== null ? `locked:${restricted}` : 'open');
  }

  try {
    const coldOpenSteerNotes: string[] = [];
    if (input.messageId !== undefined && restricted === null) {
      const coldSteers = state.deps.db
        .select()
        .from(coordinatorInput)
        .where(
          and(
            eq(coordinatorInput.threadId, managed.threadId),
            eq(coordinatorInput.stepId, input.messageId),
            eq(coordinatorInput.kind, 'steer'),
            eq(coordinatorInput.state, 'pending'),
          ),
        )
        .orderBy(asc(coordinatorInput.createdAt), sql`rowid`)
        .all();
      if (coldSteers.length > 0) {
        const mergedOwners = new Set(managed.turnOwnerMessageIdsRef.current);
        let hasNewOwners = false;
        for (const steerRow of coldSteers) {
          try {
            consumeCoordinatorInput(state.deps.db, inputRequestId(steerRow));
          } catch (error) {
            if (error instanceof HttpError && error.status === 409) continue;
            throw error;
          }
          coldOpenSteerNotes.push(steerRow.content);
          for (const oid of steerRow.ownerMessageIds ?? []) {
            mergedOwners.add(oid);
            hasNewOwners = true;
          }
        }
        if (hasNewOwners) {
          managed.turnOwnerMessageIdsRef.current = [...mergedOwners];
          managed.inFlight?.unsuppressStream?.();
          state.deps.hub?.publish(managed.teamId, () => ({ type: 'chief.updated' }));
        }
      }
    }
    const combinedPromptText =
      coldOpenSteerNotes.length > 0
        ? formatCoalescedUserMessages([promptText, ...coldOpenSteerNotes])
        : promptText;
    useModelChangeSummary(state, managed);
    const handoff = managed.pendingHandoff;
    const initial = composeTurnPrompt(state, managed, combinedPromptText, {
      handoff,
      includeMemoryTail: true,
    });
    recordTurnInjection(state.deps.streamsDir, managed.sessionId, {
      rawUserPrompt: input.prompt,
      composedPrompt: initial.text,
      trigger: input.kind,
      turnId: input.messageId,
    });
    let nextPrompt = initial.text;
    const poolAtStart =
      managed.runtime === 'pi'
        ? null
        : selectAccount(state, managed, managed.runtime, managed.model);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt === 0 && poolAtStart?.kind === 'exhausted') {
        terminalStatus = 'failed';
        terminalError = coordinatorAccountsExhaustedMessage(poolAtStart);
        break;
      }
      publishActivity('awaiting_model');
      const busyRetryOpts = {
        signal: turnAbortController.signal,
        budgetMs: state.deps.busyPromptRetryBudgetMs,
        initialDelayMs: state.deps.busyPromptRetryDelayMs,
      };
      const outcome = await promptWaitingForRuntimeIdle(managed.live, nextPrompt, busyRetryOpts);
      if (outcome.kind !== 'rejected') {
        managed.pendingHandoff = null;
        noteHandoffOwed(state.deps.store, managed.sessionId, false);
      }
      if (outcome.kind !== 'rejected' && input.messageId !== undefined) {
        const stepIdForSteer = input.messageId;
        queueMicrotask(() => {
          if (state.ops.hasActiveTurn(managed.threadId)) {
            void state.ops.deliverPendingSteers(managed.threadId, stepIdForSteer).catch(() => {});
          }
        });
      }
      if (attempt === 0 && initial.memoryCurrent !== null && outcome.kind !== 'rejected') {
        markSessionMemoryDelivered(managed.threadId, initial.memoryCurrent, state.deps.db);
      }
      if (outcome.kind === 'rejected' && !turnAbortController.signal.aborted) {
        terminalStatus = 'failed';
        terminalError = `${outcome.code}: ${outcome.reason}`;
        if (
          attempt === 0 &&
          (isThinkingSignatureMismatchError(terminalError) || isContextOverflowError(terminalError))
        ) {
          // Fall through to self-healing below.
        } else recordFailure({ failure: outcome.code, reason: outcome.reason });
        resolveDone();
      }
      await done;
      await managed.live.waitForIdle();
      while (retrySpuriousInterruptAbortPrompt !== null && !turnAbortController.signal.aborted) {
        const resendPrompt = retrySpuriousInterruptAbortPrompt;
        retrySpuriousInterruptAbortPrompt = null;
        const retryDelayMs = state.deps.spuriousInterruptAbortRetryDelayMs ?? 150;
        if (retryDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
        }
        if (turnAbortController.signal.aborted) break;
        terminalStatus = undefined;
        terminalError = undefined;
        done = new Promise<void>((resolve) => {
          resolveDone = resolve;
        });
        if (interruptReplacementRef.current !== null) {
          interruptReplacementRef.current.startedAt = Date.now();
        }
        publishActivity('awaiting_model');
        const resendOutcome = await promptWaitingForRuntimeIdle(
          managed.live,
          resendPrompt,
          busyRetryOpts,
        );
        if (resendOutcome.kind === 'rejected' && !turnAbortController.signal.aborted) {
          terminalStatus = 'failed';
          terminalError = `${resendOutcome.code}: ${resendOutcome.reason}`;
          resolveDone();
        }
        await done;
        await managed.live.waitForIdle();
      }

      const hasTurnProgress = (): boolean =>
        sealedSegments.length > 0 ||
        assistantText.trim() !== '' ||
        sawToolCall ||
        toolOrder.length > 0;
      if (
        attempt === 0 &&
        terminalStatus === 'failed' &&
        quotaFailure !== undefined &&
        managed.accountId !== undefined &&
        state.deps.hub !== undefined &&
        state.deps.user !== undefined
      ) {
        const settled = settleCoordinatorQuotaFailure(
          {
            db: state.deps.db,
            hub: state.deps.hub,
            machineHub: state.deps.machineHub,
          },
          {
            teamId: managed.teamId,
            runtime: managed.runtime,
            fromAccountId: managed.accountId,
            boundAccountId: threadAccountId(
              state.deps.store,
              managed,
              coordinatorHarnessKey(managed.runtime, managed.model),
            ),
            model: managed.model,
            quotaGroup: quotaFailure.quotaGroup,
            resetsAt: quotaResetsAtOf(quotaFailure),
          },
        );
        if (settled.kind === 'switched') {
          moveThreadToAccount(
            state,
            { teamId: managed.teamId, threadId: managed.threadId },
            {
              vendor: settled.vendor,
              account: settled.account,
              model: managed.model,
              sessionId: managed.sessionId,
            },
          );
          const retryBody = !hasTurnProgress()
            ? combinedPromptText
            : resolveHotHoldRecoveryPrompt(
                state.deps.db,
                managed.threadId,
                input.messageId,
                askUserProgress,
                sealedSegments.length,
                assistantText,
              );
          if (retryBody !== null) {
            await reopenFreshSession(state, managed);
            resetTurn();
            quotaFailure = undefined;
            nextPrompt = composeTurnPrompt(state, managed, retryBody, {
              handoff: { since: null },
              includeMemoryTail: false,
            }).text;
            continue;
          }
          break;
        }
        terminalError = coordinatorAccountsExhaustedMessage(settled);
      }
      if (
        attempt === 0 &&
        terminalStatus === 'failed' &&
        !hasTurnProgress() &&
        isContextOverflowError(terminalError)
      ) {
        const route = await compactAfterOverflow(state, managed);
        resetTurn();
        if (route === 'handoff') {
          nextPrompt = composeTurnPrompt(state, managed, combinedPromptText, {
            handoff: { since: null },
            includeMemoryTail: false,
          }).text;
        }
        continue;
      }
      if (
        attempt === 0 &&
        terminalStatus === 'failed' &&
        !hasTurnProgress() &&
        isThinkingSignatureMismatchError(terminalError)
      ) {
        state.deps.logger?.warn?.(
          {
            event: 'oar_coordinator_thinking_mismatch_handoff',
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            previousRuntimeSessionId: managed.live.runtimeSessionId,
          },
          'Anthropic thinking signature mismatch on resumed session; opening fresh native session with bounded handoff',
        );
        if (input.messageId !== undefined) {
          emitLangfuseScore({
            traceId: otlpTraceIdOfStep({
              kind: 'chief',
              buildId: managed.threadId,
              stepId: input.messageId,
            }),
            name: 'turn_retry',
            value: 0,
            ...(terminalError !== undefined ? { comment: terminalError } : {}),
          });
        }
        await reopenFreshSession(state, managed);
        resetTurn();
        nextPrompt = composeTurnPrompt(state, managed, combinedPromptText, {
          handoff: { since: null },
          includeMemoryTail: false,
        }).text;
        continue;
      }
      if (
        attempt === 0 &&
        terminalStatus === 'failed' &&
        !hasTurnProgress() &&
        isAcpHistoryOnlySessionError(terminalError)
      ) {
        state.deps.logger?.warn?.(
          {
            event: 'oar_coordinator_history_only_handoff',
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            previousRuntimeSessionId: managed.live.runtimeSessionId,
          },
          'ACP session became history-only after unconfirmed stop; opening fresh native session with bounded handoff',
        );
        await reopenFreshSession(state, managed);
        resetTurn();
        nextPrompt = composeTurnPrompt(state, managed, combinedPromptText, {
          handoff: { since: null },
          includeMemoryTail: false,
        }).text;
        continue;
      }
      const hasPersistedOutcome =
        input.messageId !== undefined &&
        readTurnOutcome(state.deps.db, input.messageId) !== undefined;
      if (
        attempt === 0 &&
        (terminalStatus ?? 'completed') === 'completed' &&
        !hasTurnProgress() &&
        !hasPersistedOutcome &&
        !turnAbortController.signal.aborted &&
        input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT
      ) {
        state.deps.logger?.warn?.(
          {
            event: 'oar_coordinator_empty_turn_retry',
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            kind: input.kind,
          },
          'Coordinator turn completed silently with zero text and zero tool calls; retrying once',
        );
        resetTurn();
        continue;
      }
      break;
    }

    const finalStatus = terminalStatus ?? 'completed';
    if (finalStatus === 'failed' && isAcpHistoryOnlySessionError(terminalError)) {
      await reopenFreshSession(state, managed).catch((error: unknown) => {
        state.deps.logger?.warn?.(
          {
            event: 'oar_coordinator_history_only_reset_failed',
            sessionId: managed.sessionId,
            threadId: managed.threadId,
            error,
          },
          'Failed to reset history-only coordinator session after failed turn',
        );
      });
    }
    const finalAssistantText = assistantText.trim();
    const measuredTtftMs =
      firstTokenAt !== undefined ? Math.max(0, firstTokenAt - turnStartAt) : null;
    if (!recordedTtft && measuredTtftMs !== null) {
      const usageStepId = input.messageId ?? `${managed.sessionId}:${managed.live.runEpoch}`;
      try {
        state.deps.db
          .update(chiefTurnUsage)
          .set({ ttftMs: sql`coalesce(${chiefTurnUsage.ttftMs}, ${measuredTtftMs})` })
          .where(
            and(
              eq(chiefTurnUsage.stepId, usageStepId),
              eq(chiefTurnUsage.threadId, managed.threadId),
            ),
          )
          .run();
      } catch (err) {
        state.deps.logger?.warn?.(
          { threadId: managed.threadId, stepId: usageStepId, err },
          'failed to persist coordinator turn TTFT',
        );
      }
    }
    const ttftBucket = classifyTtftBucket({
      coldOpen: timing?.coldOpen ?? false,
      compacting: compactingAtTurnStart,
    });
    if (measuredTtftMs !== null) {
      state.ttftMetrics.record({ bucket: ttftBucket, ttftMs: measuredTtftMs });
    }
    state.deps.logger?.info?.(
      {
        event: 'oar_coordinator_turn_timing',
        threadId: managed.threadId,
        sessionId: managed.sessionId,
        kind: input.kind,
        runtime: managed.runtime,
        ...(managed.model !== undefined ? { model: managed.model } : {}),
        ...(managed.effort !== undefined ? { effort: managed.effort } : {}),
        coldOpen: timing?.coldOpen ?? false,
        ttftBucket,
        sessionOpenMs: timing?.sessionOpenMs ?? 0,
        ttftMs: measuredTtftMs,
        firstTextMs: firstTextAt !== undefined ? Math.max(0, firstTextAt - turnStartAt) : null,
        totalMs: Math.max(0, Date.now() - turnStartAt),
        toolCount: toolOrder.length,
        status: finalStatus,
      },
      'completed OAR coordinator turn',
    );
    if (input.messageId !== undefined) {
      try {
        const fullModel = (managed.model ?? managed.runtime).trim();
        const slash = fullModel.indexOf('/');
        const otelProvider =
          slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(0, slash) : provider;
        const otelModel =
          slash > 0 && slash < fullModel.length - 1 ? fullModel.slice(slash + 1) : fullModel;
        const combinedOutput = [
          ...sealedSegments,
          ...(finalAssistantText !== '' ? [finalAssistantText] : []),
        ].join('\n\n');
        const records: CoordinatorTurnSpanRecord[] = [
          {
            kind: 'chat',
            input: nextPrompt,
            output: combinedOutput,
            at: turnStartAt,
            endAt: Math.max(turnStartAt, Date.now()),
            ...(firstTokenAt !== undefined ? { firstTokenAt } : {}),
            provider: otelProvider,
            model: otelModel,
            finishReason: finalStatus,
            usage: turnUsage,
            ...(terminalError !== undefined ? { errorMessage: terminalError } : {}),
          },
        ];
        for (const callId of toolOrder) {
          const entry = toolCalls.get(callId);
          if (entry === undefined) continue;
          let parsedArgs = entry.arguments;
          if (parsedArgs === undefined && entry.inputText !== '') {
            try {
              parsedArgs = JSON.parse(entry.inputText) as unknown;
            } catch {
              parsedArgs = entry.inputText;
            }
          }
          records.push({
            kind: 'tool',
            id: entry.id,
            name: entry.name,
            arguments: parsedArgs,
            result: entry.result,
            isError: entry.isError,
            startAt: entry.startAt,
            endAt: entry.endAt,
          });
        }
        emitCoordinatorTurnSpans(
          {
            threadId: managed.threadId,
            stepId: input.messageId,
            provider: otelProvider,
            model: otelModel,
          },
          records,
          state.deps.env,
        );
      } catch (err) {
        state.deps.logger?.warn?.(
          { threadId: managed.threadId, stepId: input.messageId, err },
          'failed to emit coordinator turn OTel spans',
        );
      }
    }
    if (
      finalStatus === 'completed' &&
      input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT &&
      managed.shadowCompaction !== null
    ) {
      managed.shadowCompaction.incrementalTurns.push({
        prompt: promptText,
        assistantText: finalAssistantText,
        completedAt: nowMs(),
      });
    }
    const suggestedReplies = repliesTail.take();
    const droppedSuggestedRepliesCount = repliesTail.takeDroppedCount();
    const summaryTokenUsage = buildMessageTokenUsage(turnUsage);
    return {
      sessionId: managed.sessionId,
      runtimeSessionId: managed.live.runtimeSessionId,
      runEpoch: managed.live.runEpoch,
      status: finalStatus,
      assistantText: finalAssistantText,
      ...(sealedSegments.length > 0 ? { sealedSegments: [...sealedSegments] } : {}),
      ...(suggestedReplies.length > 0 ? { suggestedReplies } : {}),
      ...(droppedSuggestedRepliesCount > 0 ? { droppedSuggestedRepliesCount } : {}),
      ...(minNextCreatedAt > 0 ? { minReplyCreatedAt: minNextCreatedAt } : {}),
      ...(summaryTokenUsage.total > 0 ? { tokenUsage: summaryTokenUsage } : {}),
      ...(terminalError !== undefined ? { error: terminalError } : {}),
    };
  } catch (error) {
    recordFailure(extractProviderFailureFromError(error));
    throw error;
  } finally {
    // Keep turnPromptRef.current latched until the next turn starts so late post-abort MCP calls still fail closed.
    if (managed.turnAbortControllerRef.current === turnAbortController) {
      managed.turnAbortControllerRef.current = null;
    }
    managed.rawEventListeners.delete(onRaw);
    managed.providerFailureListeners.delete(onFailure);
    managed.inFlight = null;
    if (managed.shadowCompaction?.state === 'ready' && !managed.processingQueue) {
      applyReadyShadowSwap(state, managed);
    } else if (
      managed.shadowCompactDue &&
      managed.shadowCompaction === null &&
      input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT
    ) {
      scheduleBackgroundCompaction(state, managed);
    } else if (
      managed.queue.length === 0 &&
      !managed.processingQueue &&
      input.prompt !== COORDINATOR_MEMORY_FLUSH_PROMPT
    ) {
      if (managed.compactDue) {
        scheduleBackgroundCompaction(state, managed);
      } else {
        schedulePreTtlIdleCompaction(state, managed);
      }
    }
    void state.ops.drainQueue(managed);
  }
}
