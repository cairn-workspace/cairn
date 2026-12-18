import type { ThreadReportContent } from '@cairn/shared';
import type { ChiefStreamItem } from '../fixtures/records.js';
import {
  type OarStepTraceState,
  type OarStreamBadgeStatus,
  type OarStreamDisplayItem,
  stepTraceStateOf,
} from '../oar/stream-model.js';

export interface StreamRow {
  item: ChiefStreamItem;
  i: number;
}

export interface ChannelMirror {
  kind: 'channel-mirror';
  id: string;
  todoId: string;
  title: string;
  phase: ThreadReportContent['phase'];
  fromThreadId: string;
}

export interface ThinkingGroup {
  kind: 'thinking-group';
  id?: string;
  texts: readonly string[];
}

/** A run of consecutive thinking and tool steps, shown as one 「已执行 N 步」 trace. */
export interface StepGroup {
  kind: 'step-group';
  id: string;
  steps: readonly OarStreamDisplayItem[];
  traceState?: OarStepTraceState | undefined;
}

export interface GroupedRow {
  item: ChiefStreamItem | ChannelMirror | ThinkingGroup | StepGroup;
  i: number;
}

/**
 * How much of an agent's work a conversation shows. `replies`: messages, replies and cards only (the Coordinator
 * chat, C26). `steps`: the same, plus each run of thinking and tool steps as one closed trace (a worker's task).
 */
export type ChiefDisclosure = 'replies' | 'steps';

const isTraceStep = (
  item: GroupedRow['item'],
): item is Extract<ChiefStreamItem, { kind: 'step' }> =>
  item.kind === 'step' && (item.step.kind === 'thinking' || item.step.kind === 'tool');

export function discloseSteps(
  rows: readonly GroupedRow[],
  disclosure: ChiefDisclosure,
  streamStatus: OarStreamBadgeStatus | null = null,
): GroupedRow[] {
  if (disclosure === 'replies') return rows.filter(({ item }) => item.kind !== 'step');
  const disclosed: GroupedRow[] = [];
  for (const row of rows) {
    const last = disclosed.at(-1);
    if (isTraceStep(row.item)) {
      if (last?.item.kind === 'step-group') {
        last.item = { ...last.item, steps: [...last.item.steps, row.item.step] };
      } else {
        disclosed.push({
          item: { kind: 'step-group', id: row.item.id, steps: [row.item.step] },
          i: row.i,
        });
      }
      continue;
    }
    disclosed.push(row);
  }
  for (let idx = 0; idx < disclosed.length; idx += 1) {
    const current = disclosed[idx];
    if (current?.item.kind !== 'step-group') continue;
    let followedBy: 'none' | 'content' | 'error' = 'none';
    for (let nextIdx = idx + 1; nextIdx < disclosed.length; nextIdx += 1) {
      const nextKind = disclosed[nextIdx]?.item.kind;
      if (nextKind === undefined || nextKind === 'note') continue;
      followedBy = nextKind === 'error' || nextKind === 'stopped' ? 'error' : 'content';
      break;
    }
    current.item = {
      ...current.item,
      traceState: stepTraceStateOf({ streamStatus, followedBy }),
    };
  }
  return disclosed;
}

export function groupThreadEvents(rows: readonly StreamRow[]): GroupedRow[] {
  return rows.flatMap((row): GroupedRow[] => {
    const { item } = row;
    if (item.kind === 'report-ack' || item.kind === 'thread-message') return [];
    if (item.kind === 'thread-report') {
      if (item.fromThreadId === undefined) return [];
      const { id, todoId, title, phase, fromThreadId } = item;
      return [
        { item: { kind: 'channel-mirror', id, todoId, title, phase, fromThreadId }, i: row.i },
      ];
    }
    return [row];
  });
}

export function collapseThinkingRuns(rows: readonly GroupedRow[]): GroupedRow[] {
  const collapsed: GroupedRow[] = [];
  let run: GroupedRow[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const first = run[0];
    if (first === undefined) return;
    if (run.length === 1) {
      collapsed.push(first);
    } else {
      const texts = run.flatMap(({ item }) => (item.kind === 'thinking' ? [item.text] : []));
      const id = first.item.kind === 'thinking' ? first.item.id : undefined;
      collapsed.push({
        item: { kind: 'thinking-group', ...(id !== undefined ? { id } : {}), texts },
        i: first.i,
      });
    }
    run = [];
  };
  for (const row of rows) {
    if (row.item.kind === 'thinking') {
      run.push(row);
    } else {
      flush();
      collapsed.push(row);
    }
  }
  flush();
  return collapsed;
}

const LIVE_TURN_KEY = 'live-turn';

export function chiefStreamRowKey(item: GroupedRow['item'], index: number): string | number {
  switch (item.kind) {
    case 'user':
      return item.outboxKey != null ? `outbox-${item.outboxKey}` : (item.id ?? index);
    case 'streaming':
      return item.blocked === true || item.queueWait !== undefined
        ? `streaming-wait-${index}`
        : LIVE_TURN_KEY;
    case 'robot':
      return item.id ?? index;
    case 'step':
    case 'step-group':
      return item.id;
    case 'thinking':
    case 'thinking-group':
    case 'chat-block':
    case 'question':
    case 'handoff':
    case 'takeover':
    case 'browser-entry':
    case 'own-browser-setup':
    case 'secret-request':
    case 'task-card':
    case 'runner-offline':
    case 'stopped':
    case 'error':
    case 'note':
    case 'thread-report':
    case 'thread-message':
    case 'channel-mirror':
      return item.id ?? index;
    default:
      return index;
  }
}
