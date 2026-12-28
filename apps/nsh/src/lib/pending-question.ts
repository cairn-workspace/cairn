import type { CairnBootstrap, CairnMessage, CairnTodo } from "../api/types";

const OAR_QUESTION_SESSION_PREFIX = "oar-question-session:";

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

export interface QuestionCard {
  requestId: string;
  status: "pending" | "answered" | "cancelled";
  replaced: boolean;
  cancelKind?: QuestionCancelKind;
  questions: QuestionPrompt[];
  answers: QuestionAnswer[];
  todoId?: string;
  sessionId?: string;
  merge?: QuestionMergeMeta;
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
    if (typeof marker === "string" && marker.startsWith(OAR_QUESTION_SESSION_PREFIX)) {
      const sid = marker.slice(OAR_QUESTION_SESSION_PREFIX.length).trim();
      if (sid) return sid;
    }
  }
  return undefined;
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
  const forwarded = row.forwardedFrom && typeof row.forwardedFrom === "object"
    ? (row.forwardedFrom as Record<string, unknown>)
    : undefined;
  const todoId = typeof row.todoId === "string" && row.todoId
    ? row.todoId
    : typeof forwarded?.todoId === "string" && forwarded.todoId
      ? forwarded.todoId
      : undefined;
  const sessionId = typeof row.sessionId === "string" && row.sessionId
    ? row.sessionId
    : merge?.sessionId ?? sessionIdFromAskedFor(row.askedFor);
  const cancelKind = typeof row.cancelKind === "string" && CANCEL_KINDS.has(row.cancelKind)
    ? (row.cancelKind as QuestionCancelKind)
    : undefined;
  return {
    requestId: row.requestId,
    status: row.status,
    replaced: cancelKind === "replaced",
    ...(cancelKind ? { cancelKind } : {}),
    questions: (row.questions as (QuestionPrompt & { multiSelect?: boolean; command?: unknown; options?: (QuestionOption & { action?: unknown })[] })[]).map((q) => ({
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
    })),
    answers: Array.isArray(row.answers) ? (row.answers as QuestionAnswer[]) : [],
    ...(todoId ? { todoId } : {}),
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

export function formatReviseFeedbackAnswer(header: string, reviseLabel: string, feedback: string): QuestionAnswer {
  const trimmed = feedback.trim();
  return trimmed ? { header, text: `${reviseLabel}：${trimmed}` } : { header, choices: [reviseLabel] };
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
  if (todo.projectId) {
    const projectThread = bootstrap.chiefThreads.find((t) => t.projectId === todo.projectId)?.id;
    if (projectThread) return projectThread;
  }
  return bootstrap.coordinatorChief?.threadId ?? bootstrap.chiefThreads[0]?.id ?? null;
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

export function pendingQuestionForTask(input: {
  todo: CairnTodo;
  messages: readonly CairnMessage[];
  bootstrap: CairnBootstrap | null;
  settled: ReadonlyMap<string, SettledQuestion>;
}): PendingTaskQuestion | null {
  const { todo, messages, bootstrap, settled } = input;
  const entries = bootstrap?.tasks?.entries ?? [];
  for (const entry of entries) {
    if (entry.kind === "todo" && entry.id === todo.id && entry.question?.content !== undefined) {
      const asked = questionCardOf(entry.question.content);
      const card = asked && settledCard(asked, settled.get(asked.requestId));
      if (card?.status === "pending" && entry.question.threadId) {
        return { card, threadId: entry.question.threadId };
      }
    }
  }
  for (const entry of entries) {
    if (entry.kind === "question") {
      const asked = questionCardOf(entry.content);
      const card = asked && settledCard(asked, settled.get(asked.requestId));
      if (card?.status === "pending" && cardMatchesTodo(card, todo) && entry.threadId) {
        return { card, threadId: entry.threadId };
      }
    }
  }
  for (const message of messages) {
    const asked = questionCardOf(message.content);
    const card = asked && settledCard(asked, settled.get(asked.requestId));
    if (card?.status === "pending" && cardMatchesTodo(card, todo)) {
      const threadId = chiefThreadIdForTodo(todo, bootstrap);
      if (threadId) return { card, threadId };
    }
  }
  return null;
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
