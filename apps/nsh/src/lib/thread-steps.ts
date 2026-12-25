import { t } from "../i18n";

export interface ThreadLine {
  from: "owner" | "agent";
  text: string;
}

export function threadTranscript(lines: readonly ThreadLine[], agent: string): string {
  return lines
    .filter((line) => line.text.trim())
    .map((line) => `**${line.from === "owner" ? t("threadSteps.owner") : agent}**\n\n${line.text.trim()}`)
    .join("\n\n---\n\n");
}

export function stepThread<T>(order: readonly T[], at: number, by: 1 | -1): T | null {
  if (order.length === 0) return null;
  if (at < 0) return order[by === 1 ? 0 : order.length - 1]!;
  return order[at + by] ?? null;
}
