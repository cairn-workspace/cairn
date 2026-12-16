import { chatBubbleGroups, mayContainUnbubbledBlock } from '../lib/markdown.js';
import { needsTimeDivider } from '../lib/message-time.js';
import { chiefRowShows } from './chief-row-kinds.js';
import { plainQuestionText } from './question-item.js';
import type { GroupedRow } from './thread-activity.js';

export interface BubbleRun {
  joinsPrev: boolean;
  joinsNext: boolean;
  continuesChannel?: true;
  blockGap?: true;
}

export interface BubbleRunOptions {
  cardFailure?: string | null;
  startedBy?: ReadonlyMap<GroupedRow['item'], readonly string[]>;
}

type Author = 'user' | 'robot' | null;

function opensAs(item: GroupedRow['item']): Author {
  if (item.kind === 'user') return 'user';
  if (item.kind === 'robot' || item.kind === 'chat-block') return 'robot';
  if (item.kind === 'streaming' && item.blocked !== true) return 'robot';
  if (item.kind === 'question' && plainQuestionText(item) !== null) return 'robot';
  return null;
}

function opensWithLeadingChrome(
  item: GroupedRow['item'],
  startedBy: ReadonlyMap<GroupedRow['item'], readonly string[]> | undefined,
): boolean {
  if (item.kind !== 'robot' && item.kind !== 'streaming') return false;
  return (startedBy?.get(item)?.length ?? 0) > 0;
}

function bubbleEdges(markdown: string | undefined): { first: boolean; last: boolean } {
  if (typeof markdown !== 'string' || !mayContainUnbubbledBlock(markdown)) {
    return { first: true, last: true };
  }
  const groups = chatBubbleGroups(markdown);
  return { first: groups[0]?.bubble ?? true, last: groups.at(-1)?.bubble ?? true };
}

function replyMarkdown(item: GroupedRow['item']): string | undefined | null {
  if (item.kind === 'robot') return item.markdown;
  if (item.kind === 'question') return plainQuestionText(item);
  return null;
}

function meetsAtBlock(prev: GroupedRow['item'], curr: GroupedRow['item']): boolean {
  const prevMd = replyMarkdown(prev);
  const currMd = replyMarkdown(curr);
  if (prevMd === null || currMd === null) return false;
  return !bubbleEdges(prevMd).last || !bubbleEdges(currMd).first;
}

export function bubbleRuns(
  rows: readonly GroupedRow[],
  previousAt: number | null,
  options?: BubbleRunOptions,
): BubbleRun[] {
  const cardFailure = options?.cardFailure ?? null;
  const startedBy = options?.startedBy;
  const runs: BubbleRun[] = rows.map(() => ({ joinsPrev: false, joinsNext: false }));
  let clock = previousAt;
  let prevVisibleIdx = -1;
  for (let n = 0; n < rows.length; n += 1) {
    const entry = rows[n];
    if (entry === undefined) continue;
    const { item } = entry;
    if (!chiefRowShows(item, cardFailure)) continue;
    const at = 'createdAt' in item && typeof item.createdAt === 'number' ? item.createdAt : null;
    const divided = at !== null && needsTimeDivider(clock, at);
    if (at !== null) clock = at;
    const author = opensAs(item);
    const prevItem = prevVisibleIdx >= 0 ? rows[prevVisibleIdx]?.item : undefined;
    if (
      author !== null &&
      prevItem !== undefined &&
      opensAs(prevItem) === author &&
      !divided &&
      !opensWithLeadingChrome(item, startedBy)
    ) {
      const prevRun = runs[prevVisibleIdx];
      const currRun = runs[n];
      if (meetsAtBlock(prevItem, item)) {
        if (currRun !== undefined) currRun.blockGap = true;
        prevVisibleIdx = n;
        continue;
      }
      if (prevRun !== undefined) prevRun.joinsNext = true;
      if (
        prevRun !== undefined &&
        prevItem.kind === 'user' &&
        item.kind === 'user' &&
        prevItem.channel !== undefined &&
        prevItem.channel === item.channel
      )
        prevRun.continuesChannel = true;
      if (currRun !== undefined) currRun.joinsPrev = true;
    }
    prevVisibleIdx = n;
  }
  return runs;
}
