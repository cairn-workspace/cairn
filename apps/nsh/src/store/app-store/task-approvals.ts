import { answerApproval } from "../../api/oar-and-streams";
import { t } from "../../i18n";
import type { QuestionAnswer } from "../../lib/pending-question";
import { settledQuestions, withHost } from "./state";

export async function answerTaskApproval(
  sessionId: string,
  requestId: string,
  optionId: string,
  answers: readonly QuestionAnswer[],
) {
  settledQuestions.set(new Map(settledQuestions()).set(requestId, { answers }));
  if (await withHost(t("approval.failed"), (host) => answerApproval(host, sessionId, requestId, { kind: "option", optionId }))) {
    return;
  }
  const left = new Map(settledQuestions());
  left.delete(requestId);
  settledQuestions.set(left);
}
