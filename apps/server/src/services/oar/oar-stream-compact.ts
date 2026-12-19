import {
  gitReceiptOfStreamPayload,
  OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY,
  OAR_TOOL_PAYLOAD_TRUNCATED_KEY,
  type StreamRecord,
} from '@cairn/shared';

export const WORKER_TOOL_PREVIEW_MAX_STRING_CHARS = 2_048;
export const WORKER_TOOL_METADATA_MAX_STRING_CHARS = 4_096;
export const WORKER_TOOL_PREVIEW_MAX_ITEMS = 40;
export const WORKER_TOOL_PREVIEW_MAX_DEPTH = 4;
export const WORKER_TOOL_PREVIEW_TOTAL_CHARS = 4_096;
const WORKER_TOOL_MIN_FIELD_PREVIEW_CHARS = 256;

const PRESERVED_METADATA_KEYS = new Set([
  'name',
  'toolName',
  'tool_name',
  'callId',
  'call_id',
  'id',
  'kind',
  'type',
  'stage',
  'status',
  'state',
  'outcome',
  'phase',
  'result',
  'isError',
  'is_error',
  'durationMs',
  'duration_ms',
  'runtime',
  'runtimeId',
  'harness',
  'agentPath',
  'spanId',
  'span_id',
  'messageId',
  'message_id',
  'nativeMessageId',
  'native_message_id',
  'title',
  'label',
  'header',
  'endedAt',
  'ended_at',
  'finishedAt',
  'finished_at',
  'completedAt',
  'exitCode',
  'exit_code',
  'file_path',
  'filePath',
  'file',
  'path',
  'Path',
  'notebook_path',
  'target_file',
  'TargetFile',
  'move_path',
  'command',
  'description',
  'pattern',
  'query',
  'url',
  'cwd',
  'workdir',
]);

interface CompactState {
  truncated: boolean;
  remainingChars: number;
  originalChars: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function compactString(value: string, key: string | undefined, state: CompactState): string {
  state.originalChars += value.length;
  const isMeta = key !== undefined && PRESERVED_METADATA_KEYS.has(key);
  const limit = isMeta
    ? WORKER_TOOL_METADATA_MAX_STRING_CHARS
    : Math.min(
        WORKER_TOOL_PREVIEW_MAX_STRING_CHARS,
        Math.max(WORKER_TOOL_MIN_FIELD_PREVIEW_CHARS, state.remainingChars),
      );
  if (value.length <= limit) {
    if (!isMeta) {
      state.remainingChars = Math.max(0, state.remainingChars - value.length);
    }
    return value;
  }
  state.truncated = true;
  if (!isMeta) {
    state.remainingChars = Math.max(0, state.remainingChars - limit);
  }
  return `${value.slice(0, limit)}…`;
}

function compactValue(
  value: unknown,
  depth: number,
  key: string | undefined,
  state: CompactState,
): unknown {
  if (typeof value === 'string') {
    return compactString(value, key, state);
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    if (key === 'agentPath') {
      return value;
    }
    if (depth >= WORKER_TOOL_PREVIEW_MAX_DEPTH) {
      state.truncated = true;
      return `[Array(${value.length})]`;
    }
    const count = Math.min(value.length, WORKER_TOOL_PREVIEW_MAX_ITEMS);
    if (value.length > count) {
      state.truncated = true;
    }
    let changed = value.length > count;
    const next: unknown[] = new Array(count);
    for (let index = 0; index < count; index += 1) {
      const item = value[index];
      const compacted = compactValue(item, depth + 1, undefined, state);
      if (compacted !== item) changed = true;
      next[index] = compacted;
    }
    return changed ? next : value;
  }
  if (!isPlainObject(value)) {
    return value;
  }
  if (depth >= WORKER_TOOL_PREVIEW_MAX_DEPTH) {
    state.truncated = true;
    return '[Object]';
  }
  const keys = Object.keys(value);
  const metaKeys: string[] = [];
  const otherKeys: string[] = [];
  for (const childKey of keys) {
    if (PRESERVED_METADATA_KEYS.has(childKey)) metaKeys.push(childKey);
    else otherKeys.push(childKey);
  }
  const keptOtherCount = Math.min(otherKeys.length, WORKER_TOOL_PREVIEW_MAX_ITEMS);
  if (otherKeys.length > keptOtherCount) {
    state.truncated = true;
  }
  let changed = otherKeys.length > keptOtherCount;
  const next: Record<string, unknown> = {};
  for (const childKey of metaKeys) {
    const child = value[childKey];
    const compacted = compactValue(child, depth + 1, childKey, state);
    if (compacted !== child) changed = true;
    next[childKey] = compacted;
  }
  for (let index = 0; index < keptOtherCount; index += 1) {
    const childKey = otherKeys[index];
    if (childKey === undefined) continue;
    const child = value[childKey];
    const compacted = compactValue(child, depth + 1, childKey, state);
    if (compacted !== child) changed = true;
    next[childKey] = compacted;
  }
  return changed ? next : value;
}

export function compactWorkerStreamRecord(record: StreamRecord): StreamRecord {
  if (record.kind !== 'tool') return record;
  if (gitReceiptOfStreamPayload(record.payload) !== null) return record;
  const serialized = JSON.stringify(record.payload);
  if (serialized !== undefined && serialized.length <= WORKER_TOOL_PREVIEW_TOTAL_CHARS) {
    return record;
  }
  const state: CompactState = {
    truncated: false,
    remainingChars: WORKER_TOOL_PREVIEW_TOTAL_CHARS,
    originalChars: 0,
  };
  const compacted = compactValue(record.payload, 0, undefined, state);
  if (!state.truncated) return record;
  const payload = isPlainObject(compacted)
    ? {
        ...compacted,
        [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
        [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: state.originalChars,
      }
    : {
        text: typeof compacted === 'string' ? compacted : String(compacted),
        output: compacted,
        [OAR_TOOL_PAYLOAD_TRUNCATED_KEY]: true,
        [OAR_TOOL_PAYLOAD_ORIGINAL_CHARS_KEY]: state.originalChars,
      };
  return { ...record, payload };
}

export function compactWorkerStreamRecords(records: readonly StreamRecord[]): StreamRecord[] {
  let changed = false;
  const result = new Array<StreamRecord>(records.length);
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined) continue;
    const compacted = compactWorkerStreamRecord(record);
    if (compacted !== record) changed = true;
    result[index] = compacted;
  }
  return changed ? result : [...records];
}
