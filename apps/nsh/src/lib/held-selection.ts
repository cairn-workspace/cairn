import { type Bounds, batch, signal, untracked, type ViewRef } from "nsh";
import type { FindRange } from "./conversation-find";

/** A text of a conversation that can go on showing what was selected in it. */
export interface HeldText {
  plain: () => string;
  view: () => ViewRef | undefined;
}

export interface SelectedText {
  text: string;
  start?: number;
  pageBounds?: Bounds;
}

const texts = new Set<HeldText>();
const held = signal<ReadonlyMap<HeldText, FindRange>>(new Map());

export function registerHeldText(text: HeldText): () => void {
  texts.add(text);
  return () => {
    texts.delete(text);
  };
}

export const heldRangeOf = (text: HeldText): FindRange | null => held().get(text) ?? null;

/** The text without white space, and where each of its units stands in the original. */
function squeeze(text: string): { text: string; at: number[] } {
  const at: number[] = [];
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    if (/\s/.test(text[i]!)) continue;
    out += text[i];
    at.push(i);
  }
  return { text: out, at };
}

/**
 * Where the selected words stand in one text. A selection can begin before this text or go on after
 * it, and a copy puts other line breaks between blocks than the text has, so white space is ignored.
 * `near` (0 to 1) tells equal words apart when `start` does not.
 */
export function selectedRange(plain: string, selected: string, start?: number, near = 0): FindRange | null {
  if (start !== undefined && selected.length > 0 && plain.startsWith(selected, start)) {
    return { start, end: start + selected.length };
  }
  const own = squeeze(plain);
  const words = squeeze(selected).text;
  if (own.text.length === 0 || words.length === 0) return null;
  const range = (from: number, length: number) => ({ start: own.at[from]!, end: own.at[from + length - 1]! + 1 });
  let best = -1;
  for (let i = own.text.indexOf(words); i >= 0; i = own.text.indexOf(words, i + 1)) {
    if (best < 0 || Math.abs(i - near * own.text.length) < Math.abs(best - near * own.text.length)) best = i;
  }
  if (best >= 0) return range(best, words.length);
  if (words.includes(own.text)) return range(0, own.text.length);
  for (let length = Math.min(own.text.length, words.length) - 1; length > 0; length -= 1) {
    if (own.text.endsWith(words.slice(0, length))) return range(own.text.length - length, length);
    if (own.text.startsWith(words.slice(-length))) return range(0, length);
  }
  return null;
}

/**
 * macOS clears a selection when an input takes the keyboard. This finds the texts under the selection
 * while it still shows; `show` then marks the same words until `release`.
 */
export async function findSelected(selection: SelectedText): Promise<{ show: () => void; release: () => void }> {
  const found = new Map<HeldText, FindRange>();
  const area = selection.pageBounds;
  if (area) {
    await Promise.all(
      [...texts].map(async (text) => {
        const box = await text.view()?.measure();
        if (!box) return;
        const top = box.pagePosition.y;
        const left = box.pagePosition.x;
        const { width, height } = box.bounds.size;
        const apart =
          area.origin.y >= top + height ||
          area.origin.y + area.size.height <= top ||
          area.origin.x >= left + width ||
          area.origin.x + area.size.width <= left;
        if (apart) return;
        const near = height > 0 ? Math.max(0, area.origin.y - top) / height : 0;
        const range = selectedRange(text.plain(), selection.text, selection.start, near);
        if (range) found.set(text, range);
      }),
    );
  }
  return {
    show: () => held.set(found),
    release: () => {
      if (untracked(held) === found) batch(() => held.set(new Map()));
    },
  };
}
