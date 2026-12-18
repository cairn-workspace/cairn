import type { ChiefContent, ChiefStreamItem } from '../fixtures/records.js';

export function applyLiveTextToChiefStream(
  baseStream: readonly ChiefStreamItem[],
  liveText: string,
  preSteerUserIds?: ReadonlySet<string>,
): ChiefStreamItem[] {
  if (liveText === '') return [...baseStream];
  const idx = baseStream.findLastIndex(
    (item) => item.kind === 'streaming' && item.blocked !== true,
  );
  if (idx < 0) {
    return [...baseStream, { kind: 'streaming' as const, label: '正在回复…', text: liveText }];
  }
  let steerStart = idx;
  while (steerStart > 0) {
    const prev = baseStream[steerStart - 1];
    if (
      prev?.kind === 'user' &&
      prev.pending === 'steering' &&
      prev.id !== undefined &&
      preSteerUserIds?.has(prev.id) === true
    ) {
      steerStart -= 1;
      continue;
    }
    break;
  }
  if (steerStart < idx) {
    return [
      ...baseStream.slice(0, steerStart),
      {
        kind: 'robot' as const,
        id: 'live-pre-steer-text',
        markdown: liveText,
        seconds: '',
      },
      ...baseStream.slice(steerStart),
    ];
  }
  return baseStream.map((item, i) =>
    i === idx && item.kind === 'streaming' ? { ...item, text: liveText } : item,
  );
}

export function applyOptimisticChiefSend(
  chief: ChiefContent,
  stream: ChiefStreamItem[],
  options: {
    connected: boolean;
    bound: boolean;
    hasOutage: boolean;
    sendInFlight: boolean;
    unlanded: readonly ChiefStreamItem[];
  },
): ChiefContent {
  const blocked =
    chief.waitingRerun === true ||
    chief.waitingTurn !== undefined ||
    stream.some(
      (item) =>
        item.kind === 'streaming' && (item.blocked === true || item.queueWait !== undefined),
    );
  const optimisticWorking =
    options.connected &&
    options.bound &&
    !options.hasOutage &&
    !blocked &&
    (options.sendInFlight ||
      options.unlanded.some((item) => item.kind === 'user' && item.delivery === 'sending'));
  if (!optimisticWorking) return { ...chief, stream };
  const next: ChiefContent = { ...chief, running: true, stream };
  delete next.noRunningTurn;
  return next;
}

export function appendOptimisticChiefStream(
  stream: readonly ChiefStreamItem[],
  unlanded: readonly ChiefStreamItem[],
  options: {
    connected: boolean;
    bound: boolean;
    hasOutage: boolean;
    sendInFlight?: boolean;
    blocked?: boolean;
  },
): ChiefStreamItem[] {
  const combined = [...stream, ...unlanded];
  if (!options.connected || !options.bound || options.hasOutage || options.blocked === true)
    return combined;
  const sending =
    options.sendInFlight === true ||
    unlanded.some((item) => item.kind === 'user' && item.delivery === 'sending');
  if (!sending || combined.some((item) => item.kind === 'streaming')) return combined;
  return [...combined, { kind: 'streaming', label: '处理中…' }];
}
