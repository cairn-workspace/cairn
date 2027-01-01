import { t } from "../i18n";
import { type Attachment, splitMessageAttachments } from "./message-attachments";

export type ComposerInputTarget = "question" | "chat";

export interface ReceiptSummaryItem {
  choices?: readonly string[];
  answerText: string;
  answerAttachments?: readonly string[];
}

export function resolveQuestionComposerTarget(input: {
  hasQuestion: boolean;
  collapsed: boolean;
}): ComposerInputTarget {
  return input.hasQuestion && !input.collapsed ? "question" : "chat";
}

function extractItemAttachments(item: ReceiptSummaryItem): Attachment[] {
  const joined = [item.answerText, ...(item.answerAttachments ?? [])].filter(Boolean).join("\n\n");
  if (!joined) return [];
  return splitMessageAttachments(joined).attachments;
}

export function collectReceiptAnswerAttachments(
  items: readonly ReceiptSummaryItem[],
): Attachment[] {
  const out: Attachment[] = [];
  const seen = new Set<string>();
  for (const item of items) {
    for (const att of extractItemAttachments(item)) {
      if (seen.has(att.attachmentId)) continue;
      seen.add(att.attachmentId);
      out.push(att);
    }
  }
  return out;
}

function summarizeAnswerItem(item: ReceiptSummaryItem): string {
  const choiceText = (item.choices ?? []).map((c) => c.trim()).filter(Boolean).join(", ");
  const cleanText = splitMessageAttachments(item.answerText)
    .text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[`*_>#~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (choiceText || cleanText) return choiceText || cleanText;
  const count = extractItemAttachments(item).length;
  return count > 0 ? t("question.attachmentCountBadge", { count }) : "";
}

export function buildReceiptCollapsedSummary(
  items: readonly ReceiptSummaryItem[],
  maxItems = 2,
): string {
  const picked: string[] = [];
  for (const item of items) {
    if (picked.length >= maxItems) break;
    const text = summarizeAnswerItem(item);
    if (text) picked.push(text);
  }
  return picked.join(" · ");
}
