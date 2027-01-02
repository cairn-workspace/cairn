import { type QuestionCard, sameQuestionCard } from "./pending-question";

/** A question that waits; an approval of a task has no thread. */
export interface WaitingQuestion {
  card: QuestionCard;
  threadId: string | null;
}

/** The one thing a conversation asks of the owner at its bottom. */
export type Foot =
  /** A card above the message box; `more` questions wait behind it. */
  | ({ kind: "question"; more: number } & WaitingQuestion)
  | { kind: "replies"; replies: string[] }
  | { kind: "nothing" };

export function footOf(input: {
  waiting: readonly WaitingQuestion[];
  replies: string[];
}): Foot {
  const [first, ...more] = input.waiting;
  if (first) return { kind: "question", ...first, more: more.length };
  return input.replies.length > 0 ? { kind: "replies", replies: input.replies } : { kind: "nothing" };
}

const asks = (foot: Foot) => (foot.kind === "question" ? foot : null);

/** The same question: its card may have changed. */
export function sameAsk(a: Foot, b: Foot): boolean {
  const [x, y] = [asks(a), asks(b)];
  return x === null || y === null ? x === y : x.card.requestId === y.card.requestId && x.threadId === y.threadId;
}

export function sameFoot(a: Foot, b: Foot): boolean {
  if (a.kind === "replies" && b.kind === "replies") return a.replies.join("\n") === b.replies.join("\n");
  const [x, y] = [asks(a), asks(b)];
  if (!x || !y) return a.kind === b.kind;
  return sameAsk(a, b) && sameQuestionCard(x.card, y.card) && x.more === y.more;
}
