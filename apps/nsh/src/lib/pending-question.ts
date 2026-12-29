import { INLINE_IMAGE_MIME_BY_EXT, isImageAttachmentExt } from "../../../../packages/shared/src/attachment-token";
import type { CairnMessage, CairnTodo } from "../api/types";
import { mentionPieces } from "./mentions";
import type { Attachment } from "./message-attachments";

export interface QuestionAttachment {
  attachmentId: string;
  key: string;
  label: string;
  ext: string;
  mimeType?: string;
  seq?: number;
}

export interface QuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
  decision?: string;
}

export interface QuestionPrompt {
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
  command?: string;
}

export interface QuestionAnswer {
  header: string;
  choices?: string[];
  text?: string;
}

export interface QuestionMergeMeta {
  sessionId: string;
  headSha: string;
  option: string;
  shipId?: string;
}

export interface QuestionCard {
  requestId: string;
  status: "pending" | "answered" | "cancelled";
  replaced: boolean;
  questions: QuestionPrompt[];
  answers: QuestionAnswer[];
  attachments: QuestionAttachment[];
  todoId?: string;
  sessionId?: string;
  merge?: QuestionMergeMeta;
}

export interface SettledQuestionReceipt {
  threadId: string;
  requestId: string;
  question: string;
  answer: string;
  dismissed: boolean;
  todoId?: string;
  taskTitle?: string;
  statusLabel?: string;
  settledAt: number;
}

function parseQuestionAttachments(raw: unknown): QuestionAttachment[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionAttachment[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (
      typeof row.attachmentId !== "string" ||
      typeof row.key !== "string" ||
      typeof row.label !== "string" ||
      typeof row.ext !== "string"
    ) {
      continue;
    }
    if (!row.attachmentId || seen.has(row.attachmentId)) continue;
    seen.add(row.attachmentId);
    out.push({
      attachmentId: row.attachmentId,
      key: row.key,
      label: row.label,
      ext: row.ext.toLowerCase(),
      ...(typeof row.mimeType === "string" && row.mimeType ? { mimeType: row.mimeType } : {}),
      ...(typeof row.seq === "number" && Number.isFinite(row.seq) ? { seq: row.seq } : {}),
    });
  }
  return out;
}

export function questionAttachmentsUncited(card: QuestionCard, promptText: string): QuestionAttachment[] {
  if (card.attachments.length === 0) return [];
  const cited = new Set<string>();
  for (const piece of mentionPieces(promptText)) {
    if ("mention" in piece && piece.mention.kind === "attachment") {
      cited.add(piece.mention.id);
    }
  }
  return card.attachments.filter((att) => !cited.has(att.attachmentId));
}

export function questionAttachmentToAttachment(att: QuestionAttachment): Attachment {
  const ext = att.ext.toLowerCase();
  if (isImageAttachmentExt(ext)) {
    return {
      kind: "image",
      key: att.key,
      attachmentId: att.attachmentId,
      label: att.label,
      mime: att.mimeType ?? INLINE_IMAGE_MIME_BY_EXT[ext] ?? `image/${ext}`,
    };
  }
  return {
    kind: "file",
    key: att.key,
    attachmentId: att.attachmentId,
    label: att.label,
    ext,
  };
}

export function questionCardOf(content: unknown): QuestionCard | null {
  let value = content;
  if (typeof content === "string") {
    if (!content.startsWith("{")) return null;
    try {
      value = JSON.parse(content);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (row.kind !== "ask_user_question" || typeof row.requestId !== "string" || !Array.isArray(row.questions)) return null;
  if (row.status !== "pending" && row.status !== "answered" && row.status !== "cancelled") return null;
  return {
    requestId: row.requestId,
    status: row.status,
    replaced: row.cancelKind === "replaced",
    questions: (row.questions as (QuestionPrompt & { multiSelect?: boolean; command?: unknown })[]).map((q) => ({
      header: q.header,
      question: q.question,
      options: q.options ?? [],
      multiSelect: q.multiSelect === true,
      ...(typeof q.command === "string" && q.command ? { command: q.command } : {}),
    })),
    answers: Array.isArray(row.answers) ? (row.answers as QuestionAnswer[]) : [],
    attachments: parseQuestionAttachments(row.attachments),
    ...parseCardLinks(row),
  };
}

export type SettledQuestion = { answers: readonly QuestionAnswer[] } | "dismissed";

export function settledCard(card: QuestionCard, settled: SettledQuestion | undefined): QuestionCard {
  if (!settled || card.status !== "pending") return card;
  return settled === "dismissed" ? { ...card, status: "cancelled" } : { ...card, status: "answered", answers: [...settled.answers] };
}

export function firstPendingQuestion(messages: readonly CairnMessage[], settled: ReadonlyMap<string, SettledQuestion>): QuestionCard | null {
  for (const message of messages) {
    const asked = questionCardOf(message.content);
    const card = asked && settledCard(asked, settled.get(asked.requestId));
    if (card?.status === "pending") return card;
  }
  return null;
}

const QUICK_OPTIONS = 3;
const QUICK_LABEL_CHARS = 18;

export function quickAnswersOf(card: QuestionCard): { index: number; label: string }[] | null {
  const [prompt, ...more] = card.questions;
  if (!prompt || more.length > 0 || prompt.multiSelect || needsListedChoice(prompt)) return null;
  const { options } = prompt;
  if (options.length === 0 || options.length > QUICK_OPTIONS) return null;
  if (options.some((o) => o.description || o.label.length > QUICK_LABEL_CHARS)) return null;
  return options
    .map((o, index) => ({ index, label: o.label, recommended: o.recommended === true }))
    .sort((a, b) => Number(b.recommended) - Number(a.recommended))
    .map(({ index, label }) => ({ index, label }));
}

export function needsListedChoice(prompt: QuestionPrompt): boolean {
  return prompt.options.some((o) => o.decision !== undefined);
}

export const refusal = (prompt: QuestionPrompt) => prompt.options.find((o) => o.decision === "refuse");

export const asksApproval = (prompt: QuestionPrompt) => refusal(prompt) !== undefined;

export function answerFor(prompt: QuestionPrompt, input: { typed: string; checked: readonly string[]; highlighted: number }): QuestionAnswer | null {
  const typed = input.typed.trim();
  const { header, options } = prompt;
  if (options.length === 0) return typed ? { header, text: typed } : null;
  const ordinal = /^\d{1,2}$/.test(typed) ? options[Number(typed) - 1] : undefined;
  const named = ordinal ?? options.find((o) => o.label.trim().toLowerCase() === typed.toLowerCase());
  const written = named?.label ?? typed;
  if (typed && !named && needsListedChoice(prompt)) return null;
  if (prompt.multiSelect) {
    const choices = [...new Set([...input.checked, ...(written ? [written] : [])])];
    if (choices.length > 0) return { header, choices };
    const only = options[input.highlighted];
    return only ? { header, choices: [only.label] } : null;
  }
  const choice = written || options[input.highlighted]?.label;
  return choice ? { header, choices: [choice] } : null;
}

export function answerText(answer: QuestionAnswer | undefined): string {
  return answer?.text ?? answer?.choices?.join("、") ?? "";
}

function parseCardLinks(row: Record<string, unknown>): Pick<QuestionCard, "todoId" | "sessionId" | "merge"> {
  const forwarded = row.forwardedFrom && typeof row.forwardedFrom === "object" ? (row.forwardedFrom as Record<string, unknown>) : null;
  const todoId = typeof row.todoId === "string" && row.todoId ? row.todoId : typeof forwarded?.todoId === "string" && forwarded.todoId ? forwarded.todoId : undefined;
  const rawMerge = row.merge && typeof row.merge === "object" ? (row.merge as Record<string, unknown>) : null;
  const merge: QuestionMergeMeta | undefined =
    rawMerge && typeof rawMerge.sessionId === "string" && typeof rawMerge.headSha === "string" && typeof rawMerge.option === "string"
      ? {
          sessionId: rawMerge.sessionId,
          headSha: rawMerge.headSha,
          option: rawMerge.option,
          ...(typeof rawMerge.shipId === "string" && rawMerge.shipId ? { shipId: rawMerge.shipId } : {}),
        }
      : undefined;
  const askedFor = Array.isArray(row.askedFor) ? row.askedFor.filter((v): v is string => typeof v === "string") : [];
  const markerSession = askedFor
    .map((m) => (m.startsWith("oar:question:") ? m.slice("oar:question:".length) : m.startsWith("oar:approval:") ? m.slice("oar:approval:".length) : ""))
    .find(Boolean);
  const sessionId =
    merge?.sessionId ??
    (typeof forwarded?.buildId === "string" && forwarded.buildId ? forwarded.buildId : undefined) ??
    markerSession;
  return {
    ...(todoId ? { todoId } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(merge ? { merge } : {}),
  };
}

export function questionTaskOf(card: QuestionCard, todos: readonly CairnTodo[]): CairnTodo | null {
  if (card.todoId) {
    const direct = todos.find((item) => item.id === card.todoId);
    if (direct) return direct;
  }
  const sid = card.merge?.sessionId ?? card.sessionId;
  if (!sid) return null;
  return todos.find((item) => item.latestBuildId === sid || item.oarSessionId === sid) ?? null;
}

export function choosesMergeOption(card: QuestionCard, settled: SettledQuestion): boolean {
  if (settled === "dismissed" || !card.merge) return false;
  return settled.answers[0]?.choices?.includes(card.merge.option) === true;
}

export function settledAnswersSummary(settled: SettledQuestion, unansweredLabel: string): string {
  if (settled === "dismissed") return unansweredLabel;
  const joined = settled.answers.map((item) => answerText(item)).filter(Boolean).join(" · ");
  return joined || unansweredLabel;
}
