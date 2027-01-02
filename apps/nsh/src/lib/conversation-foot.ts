import { type QuestionCard, quickAnswersOf, sameQuestionCard } from "./pending-question";

/** A question that waits; an approval of a task has no thread. */
export interface WaitingQuestion {
  card: QuestionCard;
  threadId: string | null;
}

/** The one thing a conversation asks of the owner at its bottom. */
export type Foot =
  /** A card above the message box; `more` questions wait behind it. */
  | ({ kind: "question"; more: number } & WaitingQuestion)
  /** Buttons below the question in the conversation; what is typed answers it. */
  | ({ kind: "quick" } & WaitingQuestion)
  | { kind: "replies"; replies: string[] }
  | { kind: "nothing" };

export function footOf(input: {
  waiting: readonly WaitingQuestion[];
  /** Whether this place draws the buttons of a quick question in its conversation. */
  quick: boolean;
  replies: string[];
}): Foot {
  const [first, ...more] = input.waiting;
  if (first) {
    return input.quick && quickAnswersOf(first.card) !== null
      ? { kind: "quick", ...first }
      : { kind: "question", ...first, more: more.length };
  }
  return input.replies.length > 0 ? { kind: "replies", replies: input.replies } : { kind: "nothing" };
}

const asks = (foot: Foot) => (foot.kind === "question" || foot.kind === "quick" ? foot : null);

/** The same question in the same form: its card may have changed. */
export function sameAsk(a: Foot, b: Foot): boolean {
  const [x, y] = [asks(a), asks(b)];
  return x === null || y === null ? x === y : x.kind === y.kind && x.card.requestId === y.card.requestId && x.threadId === y.threadId;
}

export function sameFoot(a: Foot, b: Foot): boolean {
  if (a.kind === "replies" && b.kind === "replies") return a.replies.join("\n") === b.replies.join("\n");
  const [x, y] = [asks(a), asks(b)];
  if (!x || !y) return a.kind === b.kind;
  return sameAsk(a, b) && sameQuestionCard(x.card, y.card) && (a.kind === "question" && b.kind === "question" ? a.more === b.more : true);
}
