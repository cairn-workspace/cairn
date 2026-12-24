/**
 * Runtime-neutral text budgeting helpers for handoff briefs.
 *
 * Moved out of the pi Coordinator runtime handoff module so the OAR handoff
 * path no longer reverse-depends on that runtime.
 */

export interface SectionBudget {
  /** Hard ceiling for this section (a giant tool result cannot exceed it). */
  max: number;
  /** Guaranteed share taken before the fair redistribution. */
  min?: number;
}

/**
 * Max-min-fair allocation of a character budget across sections. Each section
 * first receives its `min`, then the remainder is water-filled equally among
 * sections that still have room, up to each `max`. One oversized section can
 * therefore never starve the others, and no section exceeds its own ceiling.
 */
export function fairSectionBudgets(sections: readonly SectionBudget[], total: number): number[] {
  const budgets = sections.map(() => 0);
  const left = sections.map((section) => Math.max(0, section.max));
  let remaining = Math.max(0, Math.floor(total));
  for (let i = 0; i < sections.length; i += 1) {
    const give = Math.min(remaining, sections[i]?.min ?? 0, left[i] ?? 0);
    budgets[i] = give;
    left[i] = (left[i] ?? 0) - give;
    remaining -= give;
  }
  while (remaining > 0) {
    const active = left.map((room, i) => (room > 0 ? i : -1)).filter((i) => i >= 0);
    if (active.length === 0) break;
    const share = Math.floor(remaining / active.length);
    if (share === 0) {
      for (const i of active) {
        if (remaining <= 0) break;
        budgets[i] = (budgets[i] ?? 0) + 1;
        left[i] = (left[i] ?? 0) - 1;
        remaining -= 1;
      }
      break;
    }
    for (const i of active) {
      const give = Math.min(share, left[i] ?? 0);
      budgets[i] = (budgets[i] ?? 0) + give;
      left[i] = (left[i] ?? 0) - give;
      remaining -= give;
    }
  }
  return budgets;
}

/** Shared by the deterministic handoff brief so one section cannot starve the rest. */
export const HANDOFF_SECTION_BUDGETS = [
  { max: 6_000, min: 1_000 },
  { max: 8_000, min: 1_600 }, // recent tool steps
  { max: 4_000, min: 800 }, // git diff --stat
  { max: 400, min: 120 }, // error evidence
] as const satisfies readonly SectionBudget[];

function sliceSafeHead(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const code = text.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return text.slice(0, Math.max(0, end));
}

function sliceSafeTail(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  const code = text.charCodeAt(start);
  if (code >= 0xdc00 && code <= 0xdfff) start += 1;
  return text.slice(Math.min(text.length, start));
}

export function historyExcerpt(text: string, maxChars: number, pointer: string): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  const marker = `\n[cut: omitted ${text.length} chars; use ${pointer}]\n`;
  if (maxChars <= marker.length + 2) return sliceSafeHead(text, maxChars);
  const available = maxChars - marker.length;
  const headChars = Math.ceil(available * 0.5);
  const tailChars = available - headChars;
  return `${sliceSafeHead(text, headChars)}${marker}${sliceSafeTail(text, tailChars)}`;
}
