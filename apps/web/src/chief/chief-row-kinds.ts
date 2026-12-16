import type { ChiefStreamItem } from '../fixtures/records.js';
import type { ChannelMirror, StepGroup, ThinkingGroup } from './thread-activity.js';

export type ChiefRowClass = 'message' | 'card' | 'exception-alert' | 'status';

type ChiefRowKind = (ChiefStreamItem | ChannelMirror | ThinkingGroup | StepGroup)['kind'];

export const CHIEF_ROW_CLASS: Readonly<Record<ChiefRowKind, ChiefRowClass | 'hidden'>> = {
  user: 'message',
  robot: 'message',
  'chat-block': 'message',
  'channel-mirror': 'message',
  handoff: 'message',
  stopped: 'status',
  compaction: 'status',
  question: 'card',
  takeover: 'card',
  'browser-entry': 'status',
  'own-browser-setup': 'card',
  'secret-request': 'card',
  'task-card': 'card',
  'task-failure': 'exception-alert',
  error: 'exception-alert',
  'runner-offline': 'exception-alert',
  note: 'status',
  'memory-receipt': 'status',
  thinking: 'status',
  'thinking-group': 'status',
  step: 'card',
  'step-group': 'status',
  streaming: 'status',
  'thread-report': 'hidden',
  'thread-message': 'hidden',
  'report-ack': 'hidden',
};

export function chiefRowRenders(kind: string): boolean {
  const rowClass = (CHIEF_ROW_CLASS as Readonly<Record<string, ChiefRowClass | 'hidden'>>)[kind];
  return rowClass !== undefined && rowClass !== 'hidden';
}

type ChiefRowItem = ChiefStreamItem | ChannelMirror | ThinkingGroup | StepGroup;
type NeverShownKind =
  | 'thinking'
  | 'thinking-group'
  | 'thread-report'
  | 'thread-message'
  | 'report-ack';

export function chiefRowShows<T extends ChiefRowItem>(
  item: T,
  cardFailure: string | null,
): item is Exclude<T, { kind: NeverShownKind }> {
  if (!chiefRowRenders(item.kind)) return false;
  switch (item.kind) {
    case 'thinking':
    case 'thinking-group':
      return false;
    case 'error':
      return item.id === undefined || item.id !== cardFailure;
    case 'chat-block':
      return item.state !== 'failed';
    default:
      return true;
  }
}
