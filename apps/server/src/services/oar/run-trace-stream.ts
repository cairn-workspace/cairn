import { classifyOarFailureClass } from '@cairn/oar-runtime';
import {
  inputRepeatFilter,
  type RunStatus,
  type RunTraceItem,
  type RunUsage,
  type StreamRecord,
  systemInputSourceOf,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { build } from '../../db/schema.js';
import { classifyBuildCause } from '../../lib/build-cause.js';
import { type OarSessionStreamMetadata, OarStreamStore } from './oar-stream-store.js';
import { formatSessionStalledReason } from './oar-stream-tail-cache.js';
import type { TeamSession } from './run-target.js';
import {
  firstNumberField,
  firstStringField,
  plainObject,
  streamsDirOf,
  toolIsErrorFromPayload,
} from './run-timeline.js';
import {
  capRunValue,
  extractQuestionsText,
  extractRecordUsage,
  previewText,
  sumRunUsage,
  toolArgumentsOfPayload,
  toolNameOfPayload,
  toolOutputOfPayload,
} from './run-timeline-shared.js';

import { fieldText, statusTextOf } from './run-trace-items.js';

export interface StreamTrace {
  items: RunTraceItem[];
  usage: RunUsage;
  models: string[];
  lastOutcome: string | null;
  lastErrorText: string | null;
  lastStallText: string | null;
  ownerStopped: boolean;
}

export function streamTraceOf(records: readonly StreamRecord[], cap: boolean): StreamTrace {
  const items: RunTraceItem[] = [];
  const models = new Set<string>();
  const cumulative = new Map<number, RunUsage>();
  const perCall: RunUsage[] = [];
  const openTools = new Map<string, number>();
  let contextTokens: number | null = null;
  let contextWindow: number | null = null;
  let lastOutcome: string | null = null;
  let lastErrorText: string | null = null;
  let lastStallText: string | null = null;
  let ownerStopped = false;
  let sawPrompt = false;
  const repeatsShownInput = inputRepeatFilter();
  let lastTextKind: 'reply' | 'thinking' | null = null;

  const push = (item: RunTraceItem): void => {
    items.push(item);
    lastTextKind = item.kind === 'reply' || item.kind === 'thinking' ? item.kind : null;
  };
  const pushText = (kind: 'reply' | 'thinking', id: string, at: number, text: string): void => {
    const value = text.trim() === '' ? '' : text;
    if (value === '') return;
    const last = items.at(-1);
    if (lastTextKind === kind && last !== undefined && last.kind === kind) {
      last.text = `${last.text}${value}`;
      return;
    }
    push({ kind, id, at, text: value });
  };

  for (const record of records) {
    const payload = plainObject(record.payload) ?? {};
    const id = `${record.sessionId}:${record.globalSeq}`;
    const model = firstStringField(payload, ['model', 'modelId', 'model_id']);
    if (model !== null) models.add(model);
    switch (record.kind) {
      case 'user': {
        lastStallText = null;
        if (repeatsShownInput(payload)) break;
        const text = fieldText(payload, ['input', 'text', 'message', 'content', 'prompt']);
        if (text === null) break;
        const trimmed = text.trim();
        if (trimmed === '') break;
        const systemSource = systemInputSourceOf(payload);
        if (systemSource !== null) {
          push({
            kind: 'note',
            id,
            at: record.at,
            text: trimmed,
            noteKind: 'system',
            systemSource,
          });
          break;
        }
        if (!sawPrompt) {
          sawPrompt = true;
          push({ kind: 'prompt', id, at: record.at, text: trimmed });
        } else {
          push({ kind: 'user', id, at: record.at, text: trimmed });
        }
        break;
      }
      case 'assistant': {
        const text = fieldText(payload, ['text', 'delta', 'markdown', 'content', 'message']);
        if (text !== null) pushText('reply', id, record.at, text);
        break;
      }
      case 'thinking': {
        const text = fieldText(payload, ['thinking', 'text', 'content', 'delta']);
        if (text !== null) pushText('thinking', id, record.at, text);
        break;
      }
      case 'tool': {
        const callId = firstStringField(payload, ['callId', 'call_id', 'id']) ?? id;
        const name = toolNameOfPayload(payload);
        const stage = firstStringField(payload, ['stage']);
        const output = toolOutputOfPayload(payload);
        const isError = toolIsErrorFromPayload(payload);
        const endedAt =
          firstNumberField(payload, ['endedAt', 'ended_at', 'finishedAt', 'finished_at']) ??
          record.at;
        const startedAt = firstNumberField(payload, ['startedAt', 'started_at']) ?? record.at;
        const ended =
          stage === 'ended' ||
          payload.result === 'ok' ||
          payload.result === 'failed' ||
          (stage === null && output !== null);
        const openIndex = openTools.get(callId);
        if (!ended && openIndex === undefined) {
          const args = capRunValue(toolArgumentsOfPayload(payload), cap);
          openTools.set(callId, items.length);
          push({
            kind: 'tool',
            id: `${id}:tool:${callId}`,
            at: startedAt,
            name,
            arguments: args.value,
            result: null,
            isError: false,
            endedAt: null,
            truncated: args.cut,
          });
          break;
        }
        if (openIndex !== undefined) {
          const item = items[openIndex];
          if (item?.kind !== 'tool') break;
          if (!ended) {
            const args = capRunValue(toolArgumentsOfPayload(payload), cap);
            if (args.value !== null) item.arguments = args.value;
            item.truncated = item.truncated || args.cut;
            lastTextKind = null;
            break;
          }
          const args = capRunValue(toolArgumentsOfPayload(payload), cap);
          const result = capRunValue(output, cap);
          if (args.value !== null) item.arguments = args.value;
          if (output !== null) item.result = result.value;
          item.name = name === 'tool' ? item.name : name;
          item.isError = isError;
          item.endedAt = endedAt;
          item.truncated = item.truncated || args.cut || result.cut;
          openTools.delete(callId);
          lastTextKind = null;
          break;
        }
        const args = capRunValue(toolArgumentsOfPayload(payload), cap);
        const result = capRunValue(output, cap);
        push({
          kind: 'tool',
          id: `${id}:tool:${callId}`,
          at: startedAt,
          name,
          arguments: args.value,
          result: result.value,
          isError,
          endedAt,
          truncated: args.cut || result.cut,
        });
        break;
      }
      case 'question': {
        const questionText = extractQuestionsText(payload.questions);
        const text =
          (questionText === '' ? null : questionText) ??
          fieldText(payload, ['text', 'question', 'message', 'prompt']) ??
          'Question';
        push({
          kind: 'note',
          id,
          at: record.at,
          text,
          noteKind: 'question',
          requestId: firstStringField(payload, ['requestId', 'request_id', 'id']),
          status: firstStringField(payload, ['status', 'state']),
          ...(payload.answers === undefined ? {} : { answers: payload.answers }),
        });
        break;
      }
      case 'approval': {
        push({
          kind: 'note',
          id,
          at: record.at,
          text: fieldText(payload, ['text', 'action', 'command', 'message']) ?? 'Approval',
          noteKind: 'approval',
          requestId: firstStringField(payload, ['requestId', 'request_id', 'id']),
          action: firstStringField(payload, ['action', 'operation', 'command', 'name']),
          decision: firstStringField(payload, ['decision', 'choice', 'resolution']),
          status: firstStringField(payload, ['status', 'state']),
        });
        break;
      }
      case 'error': {
        const failure = firstStringField(payload, ['failure']);
        const reason = firstStringField(payload, ['reason', 'message', 'error', 'text']);
        const errorModel = firstStringField(payload, ['model']);
        if (errorModel !== null) models.add(errorModel);
        const eventName = firstStringField(payload, ['event']);
        const codeNum = firstNumberField(payload, ['code']);
        const codeStr = firstStringField(payload, ['code']);
        const codeLabel = codeNum !== null ? String(codeNum) : codeStr;
        const effectiveFailure = classifyOarFailureClass({
          failure,
          reason,
          event: eventName,
          code: codeLabel,
        });
        const detail =
          reason ??
          (eventName !== null && codeLabel !== null
            ? `${eventName} (code ${codeLabel})`
            : (eventName ?? codeLabel ?? 'session failed'));
        const text = detail.startsWith(`${effectiveFailure}:`)
          ? detail
          : `${effectiveFailure}: ${detail}`;
        lastErrorText = text;
        push({ kind: 'error', id, at: record.at, text });
        break;
      }
      case 'usage': {
        const usage = extractRecordUsage(record);
        if (usage.model !== null) models.add(usage.model);
        if (usage.cumulative !== null) cumulative.set(record.runEpoch, usage.cumulative);
        if (usage.perCall !== null) perCall.push(usage.perCall);
        if (usage.contextTokens !== null)
          contextTokens = Math.max(contextTokens ?? 0, usage.contextTokens);
        if (usage.contextWindow !== null)
          contextWindow = Math.max(contextWindow ?? 0, usage.contextWindow);
        if (usage.perCall !== null || (usage.model !== null && usage.cumulative === null)) {
          push({
            kind: 'model',
            id,
            at: record.at,
            model: usage.model,
            usage: usage.perCall,
            startedAt: firstNumberField(payload, ['startedAt', 'started_at']) ?? record.at,
            endedAt: firstNumberField(payload, ['endedAt', 'ended_at']),
          });
        }
        break;
      }
      case 'lifecycle': {
        const event = firstStringField(payload, ['event', 'state', 'status']) ?? 'lifecycle';
        if (event === 'model') {
          const name = firstStringField(payload, ['model']);
          if (name !== null) models.add(name);
          break;
        }
        if (event === 'turn_aborted' && firstStringField(payload, ['reason']) === 'owner_abort') {
          ownerStopped = true;
          push({ kind: 'stopped', id, at: record.at });
          break;
        }
        if (event === 'session_stalled') {
          const reason = formatSessionStalledReason(payload);
          lastStallText = `session_stalled: ${reason}`;
          push({
            kind: 'step',
            id,
            at: record.at,
            stepKind: event,
            status: reason,
          });
          break;
        }
        if (event === 'turn_ended') {
          lastOutcome = firstStringField(payload, ['outcome', 'status', 'state']);
          if (lastOutcome === 'completed') {
            lastStallText = null;
          }
          if (lastOutcome === 'aborted') {
            push({ kind: 'stopped', id, at: record.at });
          } else {
            push({
              kind: 'step',
              id,
              at: record.at,
              stepKind: event,
              status: statusTextOf(payload),
            });
          }
          break;
        }
        if (event === 'append_system_prompt_unsupported') {
          const reason = firstStringField(payload, ['reason']);
          push({
            kind: 'note',
            id,
            at: record.at,
            text:
              reason === null
                ? 'appendSystemPrompt unsupported by the runtime'
                : `appendSystemPrompt unsupported: ${reason}`,
          });
          break;
        }
        push({
          kind: 'step',
          id,
          at: record.at,
          stepKind: event,
          status: statusTextOf(payload),
        });
        break;
      }
      case 'raw': {
        const frameType = firstStringField(payload, ['frameType', 'type']) ?? 'raw';
        const preview = capRunValue(`raw ${frameType}: ${previewText(payload)}`, cap);
        push({
          kind: 'note',
          id,
          at: record.at,
          text: String(preview.value ?? ''),
          noteKind: 'raw',
          recordKind: frameType,
        });
        break;
      }
      case 'checkpoint':
        break;
    }
  }

  const usage = sumRunUsage([...cumulative.values(), ...perCall]);
  return {
    items,
    usage: {
      ...usage,
      ...(contextTokens === null ? {} : { contextTokens }),
      ...(contextWindow === null ? {} : { contextWindow }),
    },
    models: [...models],
    lastOutcome,
    lastErrorText,
    lastStallText,
    ownerStopped,
  };
}

export function isQuotaFailure(text: string | null, outcome: string | null): boolean {
  if (outcome !== null && /(rate.?limit|quota)/i.test(outcome)) return true;
  if (text === null) return false;
  return classifyBuildCause({ errorMessage: text, prNumber: null, ageMs: 1 }) === 'quota';
}

export function sessionRunStatus(
  owner: TeamSession,
  stream: Pick<StreamTrace, 'lastOutcome' | 'lastErrorText' | 'ownerStopped'>,
): RunStatus {
  const { lastOutcome: outcome, lastErrorText: errorText } = stream;
  if (owner.status === 'failed' && stream.ownerStopped) return 'stopped';
  const quota = isQuotaFailure(errorText, outcome);
  if (owner.status === 'failed') return quota ? 'quota' : 'failed';
  if (owner.status === 'completed') return 'done';
  if (owner.status === 'warm_idle') return outcome === 'aborted' ? 'stopped' : 'done';
  if (owner.status === 'disposed') return outcome === 'aborted' ? 'stopped' : 'done';
  if (owner.status === 'opening' || owner.status === 'active') {
    return outcome === 'aborted' ? 'stopped' : 'running';
  }
  return 'running';
}

export function sessionErrorText(db: Db, sessionId: string): string | null {
  const row = db
    .select({ errorMessage: build.errorMessage, failureDetail: build.failureDetail })
    .from(build)
    .where(eq(build.id, sessionId))
    .get();
  const message = row?.errorMessage?.trim() ?? '';
  if (message !== '') return message;
  const detail = row?.failureDetail;
  return detail === null || detail === undefined ? null : previewText(detail);
}

export interface RunTraceEnvironment {
  streamsDir?: string;
}

export function readSessionStream(
  db: Db,
  sessionId: string,
  env: RunTraceEnvironment | undefined,
): { records: StreamRecord[]; metadata: OarSessionStreamMetadata | null } {
  try {
    const store = new OarStreamStore({
      db,
      streamsDir: env?.streamsDir ?? streamsDirOf(),
    });
    return { records: store.readAll(sessionId), metadata: store.readSessionMetadata(sessionId) };
  } catch {
    return { records: [], metadata: null };
  }
}
