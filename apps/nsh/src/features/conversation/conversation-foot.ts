import { computed, untracked } from "nsh";
import { type Foot, footOf, sameAsk, sameFoot } from "../../lib/conversation-foot";
import type { QuestionAnswer } from "../../lib/pending-question";
import { answerQuestion, dismissQuestion } from "../../store/app-store";
import { createQuestionSession, type QuestionSession } from "./QuestionPanel";

/** What stands at the bottom of a conversation, with the session that answers its question. */
export function createConversationFoot(
  read: () => Parameters<typeof footOf>[0],
  answerApproval?: (requestId: string, answers: readonly QuestionAnswer[]) => Promise<unknown>,
) {
  const foot = computed<Foot>(() => footOf(read()), { equals: sameFoot });
  const ask = computed<Foot>(foot, { equals: sameAsk });
  const asked = computed<{ session: QuestionSession; quick: boolean } | null>(() => {
    const now = ask();
    if (now.kind !== "question" && now.kind !== "quick") return null;
    const { card, threadId, kind } = now;
    const readCard = () => {
      const live = foot();
      return "card" in live && live.card.requestId === card.requestId ? live.card : card;
    };
    const session =
      threadId === null && answerApproval
        ? createQuestionSession(readCard, (answers) => answerApproval(card.requestId, answers))
        : createQuestionSession(
            readCard,
            (answers) => answerQuestion(card.requestId, answers, threadId ?? undefined),
            () => dismissQuestion(card.requestId, threadId ?? undefined),
          );
    return { session, quick: kind === "quick" };
  });
  const question = () => (asked()?.quick ? null : (asked()?.session ?? null));
  return {
    asked,
    /** The session of the card above the message box. */
    question,
    /** The same, while the card is open. */
    activeQuestion: () => {
      const session = question();
      return session && !session.collapsed() ? session : null;
    },
    questionsBehind: () => {
      const now = foot();
      return now.kind === "question" ? now.more : 0;
    },
    replies: computed<string[]>(() => {
      const now = foot();
      return now.kind === "replies" ? now.replies : [];
    }),
  };
}
