import type { ThreadReportContent } from "../../../../packages/shared/src/records/message";
import type { CairnMessage, CairnTodo } from "../api/types";

export type ThreadReport = Pick<ThreadReportContent, "todoId" | "phase" | "seqNum" | "title" | "line">;

const PHASES: readonly string[] = ["done", "failed", "review", "needs-you"] satisfies ThreadReport["phase"][];

export function threadReportOf(msg: CairnMessage): ThreadReport | null {
  let content: unknown = msg.content;
  if (typeof content === "string") {
    if (!content.includes('"thread-report"')) return null;
    try {
      content = JSON.parse(content);
    } catch {
      return null;
    }
  }
  const report = content as Partial<ThreadReportContent> | null;
  if (report?.kind !== "thread-report" || !report.todoId || !report.title || !PHASES.includes(report.phase ?? "")) return null;
  return report as ThreadReport;
}

export interface PlacedReports {
  at: Map<string, ThreadReport[]>;
  joined: Set<string>;
}

export function placeThreadReports(messages: CairnMessage[], startsAfresh: (id: string) => boolean): PlacedReports {
  const at = new Map<string, ThreadReport[]>();
  const joined = new Set<string>();
  let together: ThreadReport[] | null = null;
  for (const msg of messages) {
    const report = threadReportOf(msg);
    if (!report) {
      together = null;
      continue;
    }
    if (!together || startsAfresh(msg.id)) {
      together = [report];
      at.set(msg.id, together);
      continue;
    }
    joined.add(msg.id);
    const before = together.findIndex((other) => other.todoId === report.todoId);
    if (before >= 0) together.splice(before, 1);
    together.push(report);
  }
  return { at, joined };
}

export function closingWords(report: ThreadReport): string {
  return (report.line ?? "")
    .replace(/!\[[^\]]*(?:\]\([^)]*\)?|…?$)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[*`]+|^#+\s*/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export const waitsForOwner = (report: ThreadReport, todo: CairnTodo | undefined): boolean =>
  report.phase === "needs-you" && todo?.section === "needs_input";
