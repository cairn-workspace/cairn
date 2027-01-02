import { t } from "../i18n";

export interface WakeStory {
  title?: string;
  detail: string;
}

const FOLLOW_UP = /^Scheduled follow-up you set earlier:\s*/i;
const NUMBER = String.raw`(?:PR )?(?:[\w.-]+\/[\w.-]+)?\s*#(\d+)`;
const MERGED = new RegExp(String.raw`^PR ${NUMBER} was merged\.$`, "m");
const FAILED = new RegExp(String.raw`^Failed checks on ${NUMBER}:\n((?:- .*(?:\n|$))+)`, "m");
const PASSED = new RegExp(String.raw`^Checks passed on ${NUMBER}:\n((?:- .*(?:\n|$))+)`, "m");

/** "- verify-core: failure on commit 21b8e9ca8b0b" says to a person that verify-core was the check. */
const checksOf = (lines: string): string =>
  lines
    .trim()
    .split("\n")
    .map((line) => line.replace(/: [\w-]+(?: on commit [0-9a-f]+)?$/, ""))
    .join("\n");

/**
 * What ended a wait, in the reader's words. The text that wakes a Worker is written for the model;
 * the conversation tells which pull request moved and how.
 */
export function wakeStory(text: string): WakeStory {
  const words = text.replace(FOLLOW_UP, "");
  const merged = MERGED.exec(words);
  const failed = FAILED.exec(words);
  const passed = PASSED.exec(words);
  const detail = words
    .replace(MERGED, "")
    .replace(FAILED, (_all, _number, lines: string) => checksOf(lines))
    .replace(PASSED, (_all, _number, lines: string) => checksOf(lines))
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (merged) return { title: t("standing.prMerged", { number: merged[1]! }), detail };
  if (failed) return { title: t("standing.prChecksFailed", { number: failed[1]! }), detail };
  if (passed) return { title: t("standing.prChecksPassed", { number: passed[1]! }), detail };
  return { detail };
}
