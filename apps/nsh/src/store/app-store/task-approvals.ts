import type { QuestionAnswer } from "../../lib/pending-question";
import { enqueueOptimisticMutation } from "./mutation-outbox";
import { hostConfig, sessionBridge, settledQuestions } from "./state";

export async function answerTaskApproval(
  sessionId: string,
  requestId: string,
  optionId: string,
  answers: readonly QuestionAnswer[],
) {
  const host = hostConfig();
  if (!host) return;
  settledQuestions.set(new Map(settledQuestions()).set(requestId, { answers }));
  enqueueOptimisticMutation(host, { kind: "answer-approval", sessionId, requestId, optionId });
  void sessionBridge.refreshBootstrapQuiet();
}
