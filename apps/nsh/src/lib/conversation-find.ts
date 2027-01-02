export interface FindBlock {
  key: string;
  text: string;
}

export interface FindRange {
  start: number;
  end: number;
}

export interface FindHit extends FindRange {
  key: string;
}

const escaped = (query: string) => query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function rangesOf(text: string, query: string): FindRange[] {
  if (query.trim().length === 0) return [];
  return Array.from(text.matchAll(new RegExp(escaped(query), "giu")), (m) => ({
    start: m.index,
    end: m.index + m[0].length,
  }));
}

export function hitsIn(blocks: readonly FindBlock[], query: string): FindHit[] {
  return blocks.flatMap(({ key, text }) => rangesOf(text, query).map((range) => ({ key, ...range })));
}

export function selectionMarkRange(text: string, selected: string): FindRange | null {
  const trimmed = selected.trim();
  if (trimmed.length === 0 || text.length === 0) return null;
  const exact = text.indexOf(trimmed);
  if (exact >= 0) return { start: exact, end: exact + trimmed.length };
  const pattern = trimmed.split(/\s+/).map(escaped).join("\\s+");
  const match = new RegExp(pattern, "u").exec(text);
  if (!match || match.index === undefined) return null;
  return { start: match.index, end: match.index + match[0].length };
}

export function matchesSelectionMarkKey(findKey: string | undefined, msgKey: string | undefined): boolean {
  if (msgKey === undefined) return true;
  if (!findKey) return false;
  return findKey === msgKey || findKey.startsWith(`${msgKey}:`);
}

export function stepHit(index: number, by: number, count: number): number {
  return count === 0 ? 0 : (index + by + count) % count;
}

export function screensFromEnd(scroll: { offset: number; viewport: number; content: number }): number {
  if (scroll.viewport === 0) return 0;
  return Math.max(0, scroll.content - scroll.viewport - scroll.offset) / scroll.viewport;
}
