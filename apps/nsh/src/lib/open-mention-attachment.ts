import { openAttachment } from "../store/app-store";
import { type QuestionAttachment, questionAttachmentToAttachment } from "./pending-question";

export function openQuestionAttachment(att: QuestionAttachment, attachments?: readonly QuestionAttachment[]): void {
  const all = (attachments ?? [att]).map(questionAttachmentToAttachment);
  openAttachment(questionAttachmentToAttachment(att), all);
}
