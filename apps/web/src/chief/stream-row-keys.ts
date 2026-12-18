import type { GroupedRow } from './thread-activity.js';

const LIVE_TURN_KEY = 'live-turn';

export function chiefStreamRowKeys(
  rows: readonly { item: GroupedRow['item']; i: number }[],
): (string | number)[] {
  let turn: string | number | null = null;
  let slot = 0;
  return rows.map(({ item, i }) => {
    const key = chiefStreamRowKey(item, i);
    if (item.kind === 'user') {
      turn = key;
      slot = 0;
      return key;
    }
    if (turn === null || (item.kind !== 'robot' && item.kind !== 'streaming')) return key;
    return `${turn}:reply-${slot++}`;
  });
}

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
