import type { ChiefStreamItem } from '../fixtures/records.js';
import type { OarStreamBadgeStatus } from '../oar/stream-model.js';
import { type BubbleRun, bubbleRuns } from './bubble-runs.js';
import { chiefRowShows } from './chief-row-kinds.js';
import { foldTaskCards } from './chief-task-refs.js';
import { chiefStreamRowKeys } from './stream-row-keys.js';
import {
  type ChiefDisclosure,
  collapseThinkingRuns,
  discloseSteps,
  type GroupedRow,
  groupThreadEvents,
  type StreamRow,
} from './thread-activity.js';
import { streamDividers } from './time-dividers.js';

export interface StreamLayout {
  grouped: GroupedRow[];
  keys: (string | number)[];
  pinned: number[];
  runs: BubbleRun[];
  started: ReadonlyMap<GroupedRow['item'], readonly string[]>;
  dividers: (number | null)[];
  lastAt: number | null;
}

export function layoutStream(
  list: readonly StreamRow[],
  previousAt: number | null,
  cardFailure: string | null,
  focusMessageId: string | null,
  disclosure: ChiefDisclosure,
  stepStreamStatus: OarStreamBadgeStatus | null = null,
): StreamLayout {
  const { rows: folded, startedBy } = foldTaskCards(groupThreadEvents(list));
  const grouped = discloseSteps(collapseThinkingRuns(folded), disclosure, stepStreamStatus).filter(
    ({ item }) => chiefRowShows(item, cardFailure),
  );
  const { dividers, lastAt } = streamDividers(grouped, previousAt, cardFailure);
  return {
    grouped,
    keys: chiefStreamRowKeys(grouped),
    pinned: grouped.flatMap(({ item }, n) =>
      (item.kind === 'question' && item.status === 'pending') ||
      (focusMessageId !== null && 'id' in item && item.id === focusMessageId)
        ? [n]
        : [],
    ),
    runs: bubbleRuns(grouped, previousAt, { cardFailure, startedBy }),
    started: startedBy,
    dividers,
    lastAt,
  };
}

export function workingRowLast(stream: readonly ChiefStreamItem[]): readonly ChiefStreamItem[] {
  const at = stream.findIndex((item) => item.kind === 'streaming');
  const working = stream[at];
  const after = stream.slice(at + 1);
  if (
    working === undefined ||
    working.kind !== 'streaming' ||
    after.length === 0 ||
    after.some((item) => item.kind !== 'user')
  )
    return stream;
  const streamedText =
    working.blocked !== true && working.text !== undefined && working.text !== ''
      ? working.text
      : null;
  if (streamedText !== null) {
    const hasVisibleUserAfter = after.some(
      (item) => item.kind === 'user' && item.pending !== 'queued' && item.pending !== 'held',
    );
    if (!hasVisibleUserAfter) return stream;
    const { text: _drop, ...indicator } = working;
    return [
      ...stream.slice(0, at),
      {
        kind: 'robot',
        id: 'live-pre-steer-text',
        markdown: streamedText,
        seconds: '',
      },
      ...after,
      indicator,
    ];
  }
  return [...stream.slice(0, at), ...after, working];
}
