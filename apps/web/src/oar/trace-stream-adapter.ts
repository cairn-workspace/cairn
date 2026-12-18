import type { RunTrace, RunTraceItem } from '@cairn/shared';
import type { OarStreamBadgeStatus, OarStreamDisplayItem } from './stream-model.js';

/** Convert a RunTraceItem into an OarStreamDisplayItem for unified OarStreamView rendering. */
export function mapTraceItemToDisplay(
  item: RunTraceItem,
  sessionId: string,
  seq: number,
): OarStreamDisplayItem {
  const base = {
    id: item.id,
    sessionId,
    runEpoch: 0,
    oarSeq: seq,
    globalSeq: seq,
    at: item.at,
    title: null,
    text: '',
    status: null,
    messageId: null,
    agentPath: [],
    spanId: null,
    payload: item,
  };
  switch (item.kind) {
    case 'user':
      return { ...base, kind: 'user', text: item.text, markdown: item.text };
    case 'reply':
      return { ...base, kind: 'assistant', text: item.text, markdown: item.text };
    case 'thinking':
      return { ...base, kind: 'thinking', text: item.text };
    case 'tool':
      return {
        ...base,
        kind: 'tool',
        callId: item.id,
        name: item.name,
        input: item.arguments,
        output: item.result,
        isError: item.isError,
        status: item.endedAt === null ? 'started' : item.isError ? 'failed' : 'completed',
      };
    case 'error':
      return { ...base, kind: 'error', text: item.text, code: null };
    case 'stopped':
      return { ...base, kind: 'lifecycle', state: 'stopped', text: 'stopped' };
    case 'wake':
      return { ...base, kind: 'lifecycle', state: 'wake', text: item.reason };
    case 'prompt':
      return { ...base, kind: 'user', text: item.text, markdown: item.text };
    case 'compaction':
      return {
        ...base,
        kind: 'lifecycle',
        state: 'compaction',
        text: item.trigger ?? 'compaction',
      };
    case 'step':
      return {
        ...base,
        kind: 'lifecycle',
        state: item.status,
        text: `${item.stepKind} · ${item.status}`,
      };
    case 'note':
      if (item.noteKind === 'system') {
        return { ...base, kind: 'notice', text: item.text, source: item.systemSource ?? 'other' };
      }
      return {
        ...base,
        kind: 'lifecycle',
        state: item.status ?? null,
        text: item.text,
      };
    case 'model':
      return {
        ...base,
        kind: 'lifecycle',
        state: item.model ?? null,
        text: item.model ?? 'model',
      };
  }
}

/** Map a RunTrace terminal/active status into OarStreamView's badge status. */
export function streamStatusOfTrace(status: RunTrace['status']): OarStreamBadgeStatus {
  switch (status) {
    case 'running':
      return 'running';
    case 'done':
      return 'done';
    case 'stopped':
      return 'cancelled';
    default:
      return 'failed';
  }
}
