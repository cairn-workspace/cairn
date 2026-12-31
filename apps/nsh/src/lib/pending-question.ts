import { INLINE_IMAGE_MIME_BY_EXT, isImageAttachmentExt, parseAttachmentTokenLines } from "../../../../packages/shared/src/protocol/attachment-token";
import type { CairnBootstrap, CairnMessage, CairnTodo } from "../api/types";
import { mentionPieces, mentionToken } from "./mentions";
import type { Attachment } from "./message-attachments";
import {
  getCollapsedQuestionIds,
  hydrateCollapsedQuestions,
  isQuestionCollapsed,
  MAX_COLLAPSED_QUESTIONS,
  parseCollapsedQuestionIds,
  pruneCollapsedQuestionIds,
  resetCollapsedQuestions,
  setQuestionCollapsed,
} from "./collapsed-questions";

const OAR_QUESTION_SESSION_PREFIX = "oar-question-session:";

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
  action?: "revise";
}

export interface QuestionPrompt {
  header: string;
  question: string;
  options: QuestionOption[];
  multiSelect: boolean;
  command?: string;
  attachments?: QuestionAttachment[];
}

export interface QuestionAnswer {
  header: string;
  choices?: string[];
  text?: string;
  skipped?: true;
  attachments?: string[];
}

export interface QuestionMergeMeta {
  sessionId: string;
  headSha: string;
  option: string;
  reviseOption?: string;
  shipId?: string;
}

export type QuestionCancelKind =
  | "skipped"
  | "superseded_by_message"
  | "superseded_by_discussion"
  | "task_ended"
  | "turn_ended"
  | "replaced";

const CANCEL_KINDS = new Set<string>([
  "skipped",
  "superseded_by_message",
  "superseded_by_discussion",
  "task_ended",
  "turn_ended",
  "replaced",
]);

export type QuestionOrigin =
  | { kind: "coordinator" }
  | { kind: "worker"; todoId: string; title: string };

export interface QuestionCard {
  requestId: string;
  status: "pending" | "answered" | "cancelled";
  replaced: boolean;
  cancelKind?: QuestionCancelKind;
  questions: QuestionPrompt[];
  answers: QuestionAnswer[];
  attachments: QuestionAttachment[];
  todoId?: string;
  origin?: QuestionOrigin;
  sessionId?: string;
  merge?: QuestionMergeMeta;
}

export {
  getCollapsedQuestionIds,
  hydrateCollapsedQuestions,
  isQuestionCollapsed,
  MAX_COLLAPSED_QUESTIONS,
  parseCollapsedQuestionIds,
  resetCollapsedQuestions,
  setQuestionCollapsed,
};

export function pruneCollapsedQuestions(
  messages: readonly CairnMessage[],
  settled: ReadonlyMap<string, SettledQuestion>,
  bootstrap?: CairnBootstrap | null,
): boolean {
  const settledIds = new Set<string>(settled.keys());
  for (const message of messages) {
    const asked = questionCardOf(message.content);
    if (!asked) continue;
    const card = settledCard(asked, settled.get(asked.requestId));
    if (card.status !== "pending") settledIds.add(card.requestId);
  }
  const singleThread = bootstrap !== undefined && bootstrap !== null && (bootstrap.chiefThreads?.length ?? 0) <= 1;
  if (!singleThread) {
    return pruneCollapsedQuestionIds(settledIds);
  }
  const liveIds = new Set<string>();
  for (const card of pendingQuestions(messages, settled)) {
    liveIds.add(card.requestId);
  }
  for (const entry of bootstrap.tasks?.entries ?? []) {
    const raw = entry.kind === "question" ? entry.content : entry.kind === "todo" ? entry.question?.content : undefined;
    if (raw === undefined) continue;
    const asked = questionCardOf(raw);
    if (!asked) continue;
    const card = settledCard(asked, settled.get(asked.requestId));
    if (card.status === "pending") liveIds.add(card.requestId);
  }
  return pruneCollapsedQuestionIds(settledIds, liveIds);
}

export function askAttachmentScope(requestId: string, step: number): string {
  return `ask:${requestId}:step:${step}`;
}

function parseQuestionOrigin(raw: unknown): QuestionOrigin | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  if (row.kind === "coordinator") return { kind: "coordinator" };
  if (
    row.kind === "worker" &&
    typeof row.todoId === "string" &&
    row.todoId.length > 0 &&
    typeof row.title === "string" &&
    row.title.length > 0
  ) {
    return { kind: "worker", todoId: row.todoId, title: row.title };
  }
  return undefined;
}

function sameQuestionOrigin(a: QuestionOrigin | undefined, b: QuestionOrigin | undefined): boolean {
  if (a === b) return true;
  if (!a || !b || a.kind !== b.kind) return false;
  if (a.kind === "coordinator") return true;
  return b.kind === "worker" && a.todoId === b.todoId && a.title === b.title;
}

export interface PendingTaskQuestion {
  card: QuestionCard;
  threadId: string;
}

function parseMergeMeta(raw: unknown): QuestionMergeMeta | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const row = raw as Record<string, unknown>;
  if (typeof row.sessionId !== "string" || typeof row.headSha !== "string" || typeof row.option !== "string") {
    return undefined;
  }
  return {
    sessionId: row.sessionId,
    headSha: row.headSha,
    option: row.option,
    ...(typeof row.reviseOption === "string" && row.reviseOption ? { reviseOption: row.reviseOption } : {}),
    ...(typeof row.shipId === "string" && row.shipId ? { shipId: row.shipId } : {}),
  };
}

function sessionIdFromAskedFor(askedFor: unknown): string | undefined {
  if (!Array.isArray(askedFor)) return undefined;
  for (let i = askedFor.length - 1; i >= 0; i -= 1) {
    const marker = askedFor[i];
    if (typeof marker !== "string") continue;
    if (marker.startsWith(OAR_QUESTION_SESSION_PREFIX)) {
      const sid = marker.slice(OAR_QUESTION_SESSION_PREFIX.length).trim();
      if (sid) return sid;
    }
    if (marker.startsWith("oar:question:")) {
      const sid = marker.slice("oar:question:".length).trim();
      if (sid) return sid;
    }
    if (marker.startsWith("oar:approval:")) {
      const sid = marker.slice("oar:approval:".length).trim();
      if (sid) return sid;
    }
  }
  return undefined;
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

export function questionAttachmentsUncitedAcrossCard(card: QuestionCard): QuestionAttachment[] {
  if (card.attachments.length === 0) return [];
  const cited = new Set<string>();
  for (const prompt of card.questions) {
    for (const piece of mentionPieces(prompt.question)) {
      if ("mention" in piece && piece.mention.kind === "attachment") {
        cited.add(piece.mention.id);
      }
    }
  }
  return card.attachments.filter((att) => !cited.has(att.attachmentId));
}

export function questionHasPerQuestionAttachments(card: QuestionCard): boolean {
  return card.questions.some((prompt) => (prompt.attachments?.length ?? 0) > 0);
}

export function questionUnboundCardAttachments(card: QuestionCard): QuestionAttachment[] {
  if (card.attachments.length === 0) return [];
  const boundIds = new Set<string>();
  for (const q of card.questions) {
    for (const att of q.attachments ?? []) {
      boundIds.add(att.attachmentId);
    }
  }
  return questionAttachmentsUncitedAcrossCard(card).filter((att) => !boundIds.has(att.attachmentId));
}

export function questionAttachmentsForPrompt(card: QuestionCard, index: number): QuestionAttachment[] {
  const prompt = card.questions[index];
  if (!prompt) return [];
  const boundIds = new Set<string>();
  for (const q of card.questions) {
    for (const att of q.attachments ?? []) {
      boundIds.add(att.attachmentId);
    }
  }
  const citedInPrompt = new Set<string>();
  for (const piece of mentionPieces(prompt.question)) {
    if ("mention" in piece && piece.mention.kind === "attachment") {
      citedInPrompt.add(piece.mention.id);
    }
  }
  const out: QuestionAttachment[] = [];
  const seen = new Set<string>();
  for (const att of prompt.attachments ?? []) {
    if (citedInPrompt.has(att.attachmentId) || seen.has(att.attachmentId)) continue;
    seen.add(att.attachmentId);
    out.push(att);
  }
  if (index === 0 && !(card.questions.length > 1 && questionHasPerQuestionAttachments(card))) {
    for (const att of questionAttachmentsUncitedAcrossCard(card)) {
      if (boundIds.has(att.attachmentId) || seen.has(att.attachmentId)) continue;
      seen.add(att.attachmentId);
      out.push(att);
    }
  }
  return out;
}

export function questionTextWithInlineAttachments(
  questionText: string,
  uncited: readonly QuestionAttachment[],
): string {
  if (uncited.length === 0) return questionText;
  const tokens = uncited.map((att) =>
    mentionToken({
      kind: "attachment",
      id: att.attachmentId,
      label: att.label.replace(/[\r\n]+/g, " ").trim() || att.attachmentId,
    }),
  );
  const base = questionText.trimEnd();
  return base.length > 0 ? `${base} ${tokens.join(" ")}` : tokens.join(" ");
}

function sameQuestionAttachment(a: QuestionAttachment, b: QuestionAttachment): boolean {
  return (
    a.attachmentId === b.attachmentId &&
    a.key === b.key &&
    a.label === b.label &&
    a.ext === b.ext &&
    a.mimeType === b.mimeType &&
    a.seq === b.seq
  );
}

function sameQuestionOption(a: QuestionOption, b: QuestionOption): boolean {
  return (
    a.label === b.label &&
    a.description === b.description &&
    a.recommended === b.recommended &&
    a.decision === b.decision &&
    a.action === b.action
  );
}

function sameQuestionMergeMeta(a?: QuestionMergeMeta, b?: QuestionMergeMeta): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.sessionId === b.sessionId &&
    a.headSha === b.headSha &&
    a.option === b.option &&
    a.reviseOption === b.reviseOption &&
    a.shipId === b.shipId
  );
}

function sameQuestionPrompt(a: QuestionPrompt, b: QuestionPrompt): boolean {
  const aa = a.attachments ?? [];
  const ba = b.attachments ?? [];
  return (
    a.header === b.header &&
    a.question === b.question &&
    a.multiSelect === b.multiSelect &&
    a.command === b.command &&
    a.options.length === b.options.length &&
    a.options.every((opt, idx) => sameQuestionOption(opt, b.options[idx]!)) &&
    aa.length === ba.length &&
    aa.every((att, idx) => sameQuestionAttachment(att, ba[idx]!))
  );
}

function sameQuestionAnswer(a: QuestionAnswer, b: QuestionAnswer): boolean {
  if (a.header !== b.header || a.text !== b.text || Boolean(a.skipped) !== Boolean(b.skipped)) return false;
  const ac = a.choices ?? [], bc = b.choices ?? [], aa = a.attachments ?? [], ba = b.attachments ?? [];
  return ac.length === bc.length && ac.every((c, i) => c === bc[i]) && aa.length === ba.length && aa.every((x, i) => x === ba[i]);
}

export function sameQuestionCard(a: QuestionCard | null, b: QuestionCard | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.requestId === b.requestId &&
    a.status === b.status &&
    a.replaced === b.replaced &&
    a.cancelKind === b.cancelKind &&
    a.todoId === b.todoId &&
    sameQuestionOrigin(a.origin, b.origin) &&
    a.sessionId === b.sessionId &&
    sameQuestionMergeMeta(a.merge, b.merge) &&
    a.questions.length === b.questions.length &&
    a.questions.every((q, idx) => sameQuestionPrompt(q, b.questions[idx]!)) &&
    a.answers.length === b.answers.length &&
    a.answers.every((ans, idx) => sameQuestionAnswer(ans, b.answers[idx]!)) &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((att, idx) => sameQuestionAttachment(att, b.attachments[idx]!))
  );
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
  const merge = parseMergeMeta(row.merge);
  const origin = parseQuestionOrigin(row.origin);
  const forwarded = row.forwardedFrom && typeof row.forwardedFrom === "object"
    ? (row.forwardedFrom as Record<string, unknown>)
    : undefined;
  const todoId = typeof row.todoId === "string" && row.todoId
    ? row.todoId
    : origin?.kind === "worker"
      ? origin.todoId
      : typeof forwarded?.todoId === "string" && forwarded.todoId
        ? forwarded.todoId
        : undefined;
  const sessionId = typeof row.sessionId === "string" && row.sessionId
    ? row.sessionId
    : merge?.sessionId ??
      (typeof forwarded?.buildId === "string" && forwarded.buildId ? forwarded.buildId : undefined) ??
      sessionIdFromAskedFor(row.askedFor);
  const cancelKind = typeof row.cancelKind === "string" && CANCEL_KINDS.has(row.cancelKind)
    ? (row.cancelKind as QuestionCancelKind)
    : undefined;
  return {
    requestId: row.requestId,
    status: row.status,
    replaced: cancelKind === "replaced",
    ...(cancelKind ? { cancelKind } : {}),
    questions: (row.questions as (QuestionPrompt & { multiSelect?: boolean; command?: unknown; attachments?: unknown; options?: (QuestionOption & { action?: unknown })[] })[]).map((q) => {
      const qAttachments = parseQuestionAttachments(q.attachments);
      return {
        header: q.header,
        question: q.question,
        options: (q.options ?? []).map((o) => ({
          label: o.label,
          ...(o.description !== undefined ? { description: o.description } : {}),
          ...(o.recommended !== undefined ? { recommended: o.recommended } : {}),
          ...(o.decision !== undefined ? { decision: o.decision } : {}),
          ...(o.action === "revise" ? { action: "revise" as const } : {}),
        })),
        multiSelect: q.multiSelect === true,
        ...(typeof q.command === "string" && q.command ? { command: q.command } : {}),
        ...(qAttachments.length > 0 ? { attachments: qAttachments } : {}),
      };
    }),
    answers: Array.isArray(row.answers) ? (row.answers as QuestionAnswer[]) : [],
    attachments: parseQuestionAttachments(row.attachments),
    ...(todoId ? { todoId } : {}),
    ...(origin ? { origin } : {}),
    ...(sessionId ? { sessionId } : {}),
    ...(merge ? { merge } : {}),
  };
}

export function isSupersededByDiscussion(card: Pick<QuestionCard, "cancelKind">): boolean {
  return card.cancelKind === "superseded_by_message" || card.cancelKind === "superseded_by_discussion";
}

export function reviseOptionOf(card: QuestionCard): QuestionOption | null {
  if (!card.merge || card.questions.length !== 1) return null;
  const prompt = card.questions[0]!;
  if (prompt.multiSelect || prompt.options.length < 2) return null;
  const explicit = prompt.options.find((o) => o.action === "revise");
  if (explicit) return explicit;
  if (card.merge.reviseOption) {
    const named = prompt.options.find((o) => o.label === card.merge!.reviseOption);
    if (named) return named;
  }
  const last = prompt.options.at(-1);
  if (last && last.label !== card.merge.option && last.decision === undefined) return last;
  return null;
}

function splitAnswerTokens(tokens: readonly string[] | undefined): { images: string[]; files: string[] } {
  const images: string[] = [], files: string[] = [];
  for (const raw of tokens ?? []) {
    const token = raw.trim();
    if (!token) continue;
    const refs = parseAttachmentTokenLines(token);
    if (refs.length === 1 && refs[0] !== undefined && isImageAttachmentExt(refs[0].ext)) images.push(token);
    else files.push(token);
  }
  return { images, files };
}
export function formatReviseFeedbackAnswer(header: string, reviseLabel: string, feedback: string, attachments?: readonly string[]): QuestionAnswer {
  const { images, files } = splitAnswerTokens(attachments);
  const trimmed = [feedback.trim(), ...files].filter(Boolean).join("\n\n");
  const att = images.length > 0 ? { attachments: images } : {};
  return trimmed ? { header, text: `${reviseLabel}：${trimmed}`, ...att } : { header, choices: [reviseLabel], ...att };
}

export function cardMatchesTodo(
  card: QuestionCard,
  todo: Pick<CairnTodo, "id" | "oarSessionId" | "latestBuildId">,
): boolean {
  if (card.todoId && card.todoId === todo.id) return true;
  if (todo.oarSessionId && (card.sessionId === todo.oarSessionId || card.merge?.sessionId === todo.oarSessionId)) {
    return true;
  }
  if (todo.latestBuildId && (card.sessionId === todo.latestBuildId || card.merge?.sessionId === todo.latestBuildId)) {
    return true;
  }
  return false;
}

export function linkedTodoOfCard(card: QuestionCard, todos: readonly CairnTodo[]): CairnTodo | null {
  return todos.find((todo) => cardMatchesTodo(card, todo)) ?? null;
}

export function chiefThreadIdForTodo(
  todo: Pick<CairnTodo, "projectId">,
  bootstrap: CairnBootstrap | null,
): string | null {
  if (!bootstrap) return null;
  const chiefThreads = Array.isArray(bootstrap.chiefThreads) ? bootstrap.chiefThreads : [];
  if (todo.projectId) {
    const projectThread = chiefThreads.find((t) => t.projectId === todo.projectId)?.id;
    if (projectThread) return projectThread;
  }
  return bootstrap.coordinatorChief?.threadId ?? chiefThreads[0]?.id ?? null;
}

export type SettledQuestion = { answers: readonly QuestionAnswer[] } | "dismissed";

export function settledCard(card: QuestionCard, settled: SettledQuestion | undefined): QuestionCard {
  if (!settled || card.status !== "pending") return card;
  return settled === "dismissed" ? { ...card, status: "cancelled" } : { ...card, status: "answered", answers: [...settled.answers] };
}

export function pendingQuestions(messages: readonly CairnMessage[], settled: ReadonlyMap<string, SettledQuestion>): QuestionCard[] {
  const result: QuestionCard[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    const asked = questionCardOf(message.content);
    const card = asked && settledCard(asked, settled.get(asked.requestId));
    if (card?.status !== "pending" || seen.has(card.requestId)) continue;
    seen.add(card.requestId);
    result.push(card);
  }
  return result;
}

export function firstPendingQuestion(messages: readonly CairnMessage[], settled: ReadonlyMap<string, SettledQuestion>): QuestionCard | null {
  return pendingQuestions(messages, settled)[0] ?? null;
}

export function pendingQuestionsForTask(input: {
  todo: CairnTodo;
  messages: readonly CairnMessage[];
  bootstrap: CairnBootstrap | null;
  settled: ReadonlyMap<string, SettledQuestion>;
}): PendingTaskQuestion[] {
  const { todo, messages, bootstrap, settled } = input;
  const entries = bootstrap?.tasks?.entries ?? [];
  const result: PendingTaskQuestion[] = [];
  const seen = new Set<string>();
  const push = (card: QuestionCard | null, threadId: string | null | undefined) => {
    if (!card || card.status !== "pending" || !threadId || seen.has(card.requestId)) return;
    seen.add(card.requestId);
    result.push({ card, threadId });
  };
  for (const entry of entries) {
    if (entry.kind === "todo" && entry.id === todo.id && entry.question?.content !== undefined) {
      const asked = questionCardOf(entry.question.content);
      const card = asked && settledCard(asked, settled.get(asked.requestId));
      push(card, entry.question.threadId);
    }
  }
  for (const entry of entries) {
    if (entry.kind === "question") {
      const asked = questionCardOf(entry.content);
      const card = asked && settledCard(asked, settled.get(asked.requestId));
      if (card && cardMatchesTodo(card, todo)) push(card, entry.threadId);
    }
  }
  const fallbackThreadId = chiefThreadIdForTodo(todo, bootstrap);
  for (const message of messages) {
    const asked = questionCardOf(message.content);
    const card = asked && settledCard(asked, settled.get(asked.requestId));
    if (card && cardMatchesTodo(card, todo)) push(card, fallbackThreadId);
  }
  return result;
}

export function pendingQuestionForTask(input: {
  todo: CairnTodo;
  messages: readonly CairnMessage[];
  bootstrap: CairnBootstrap | null;
  settled: ReadonlyMap<string, SettledQuestion>;
}): PendingTaskQuestion | null {
  return pendingQuestionsForTask(input)[0] ?? null;
}

export interface SplitTaskHeading {
  prefix: string;
  prefixSpace: boolean;
  suffix: string;
  suffixSpace: boolean;
}

export function splitTaskHeading(template: string): SplitTaskHeading {
  const token = "{task}";
  const idx = template.indexOf(token);
  if (idx === -1) {
    return { prefix: template, prefixSpace: false, suffix: "", suffixSpace: false };
  }
  const rawPrefix = template.slice(0, idx);
  const rawSuffix = template.slice(idx + token.length);
  return {
    prefix: rawPrefix.trimEnd(),
    prefixSpace: rawPrefix.endsWith(" "),
    suffix: rawSuffix.trimStart(),
    suffixSpace: rawSuffix.startsWith(" "),
  };
}

const QUICK_OPTIONS = 3;
const QUICK_LABEL_CHARS = 18;

export function quickAnswersOf(card: QuestionCard): { index: number; label: string }[] | null {
  if (card.merge) return null;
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

export function answerFor(prompt: QuestionPrompt, input: { typed: string; checked: readonly string[]; highlighted: number; attachments?: readonly string[] }): QuestionAnswer | null {
  const typed = input.typed.trim();
  const { images, files } = splitAnswerTokens(input.attachments);
  if (images.length > 10 || ((images.length > 0 || files.length > 0) && needsListedChoice(prompt))) return null;
  const att = images.length > 0 ? { attachments: images } : {};
  const { header, options } = prompt;
  if (options.length === 0) {
    const text = [typed, ...files].filter(Boolean).join("\n\n");
    return text || images.length > 0 ? { header, ...(text ? { text } : {}), ...att } : null;
  }
  const ordinal = /^\d{1,2}$/.test(typed) ? options[Number(typed) - 1] : undefined;
  const named = ordinal ?? options.find((o) => o.label.trim().toLowerCase() === typed.toLowerCase());
  const base = named?.label ?? typed;
  const written = files.length > 0 ? [base, ...files].filter(Boolean).join("\n\n") : base;
  if (typed && !named && needsListedChoice(prompt)) return null;
  if (prompt.multiSelect) {
    const choices = [...new Set([...input.checked, ...(written ? [written] : [])])];
    if (choices.length > 0) return { header, choices, ...att };
    const only = options[input.highlighted];
    return only ? { header, choices: [only.label], ...att } : images.length > 0 ? { header, ...att } : null;
  }
  const choice = written || options[input.highlighted]?.label;
  return choice ? { header, choices: [choice], ...att } : images.length > 0 ? { header, ...att } : null;
}

export function answerText(answer: QuestionAnswer | undefined): string {
  const body = answer?.text ?? answer?.choices?.join("、") ?? "";
  const labels = (answer?.attachments ?? []).map((tok) => parseAttachmentTokenLines(tok)[0]?.label ?? tok.trim()).filter(Boolean);
  return labels.length === 0 ? body : body ? `${body} · ${labels.join("、")}` : labels.join("、");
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

export interface ParsedWorkerQuestionAnswerItem {
  header: string;
  question: string;
  answer: string;
}

export interface ParsedWorkerQuestionAnswer {
  items: ParsedWorkerQuestionAnswerItem[];
}

const WORKER_QA_OPEN = "The owner answered the question that paused this work.";
const WORKER_QA_CLOSE = "Use that answer and resume the work; ask again only if the answer is genuinely insufficient.";

export function parseWorkerQuestionAnswer(rawText: string): ParsedWorkerQuestionAnswer | null {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(WORKER_QA_OPEN) || !trimmed.endsWith(WORKER_QA_CLOSE)) return null;
  const lines = trimmed.split(/\r?\n/);
  if (lines.length < 3) return null;
  const body = lines.slice(1, -1);
  const items: ParsedWorkerQuestionAnswerItem[] = [];
  let current: { header: string; questionLines: string[]; answerLines: string[]; inAnswer: boolean } | null = null;
  const flush = () => {
    if (!current) return;
    items.push({
      header: current.header.trim(),
      question: current.questionLines.join("\n").trim(),
      answer: current.answerLines.join("\n").trim(),
    });
    current = null;
  };
  for (const line of body) {
    if (line.startsWith("- ")) {
      flush();
      const rest = line.slice(2);
      const colonIdx = rest.indexOf(": ");
      if (colonIdx <= 0) return null;
      current = {
        header: rest.slice(0, colonIdx),
        questionLines: [rest.slice(colonIdx + 2)],
        answerLines: [],
        inAnswer: false,
      };
      continue;
    }
    if (!current) return null;
    if (!current.inAnswer && line.startsWith("  Answer: ")) {
      current.inAnswer = true;
      current.answerLines.push(line.slice("  Answer: ".length));
      continue;
    }
    if (!current.inAnswer && line === "  Answer:") {
      current.inAnswer = true;
      current.answerLines.push("");
      continue;
    }
    const stripped = line.startsWith("  ") ? line.slice(2) : line;
    if (current.inAnswer) current.answerLines.push(stripped);
    else current.questionLines.push(stripped);
  }
  flush();
  return items.length > 0 ? { items } : null;
}
