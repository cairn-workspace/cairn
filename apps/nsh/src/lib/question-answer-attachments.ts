import { isImageAttachmentExt, parseAttachmentTokenLines } from "../../../../packages/shared/src/protocol/attachment-token";
import type { PendingAttachment } from "../api/types";
import { t } from "../i18n";
import { pendingAttachmentsFor, setPendingAttachmentsFor, showToast } from "../store/app-store";
import { needsListedChoice, type QuestionCard } from "./pending-question";

export const QUESTION_ANSWER_MAX_IMAGES = 10;

export function splitQuestionAttachmentTokens(tokens: readonly string[]): { images: string[]; files: string[] } {
  const images: string[] = [];
  const files: string[] = [];
  for (const raw of tokens) {
    const token = raw.trim();
    if (!token) continue;
    const refs = parseAttachmentTokenLines(token);
    if (refs.length === 1 && refs[0] !== undefined && isImageAttachmentExt(refs[0].ext)) images.push(token);
    else files.push(token);
  }
  return { images, files };
}

export function readyAttachmentTokensFor(attachments: readonly PendingAttachment[]): string[] {
  return attachments.filter((a) => !a.uploading && !a.error && Boolean(a.token)).map((a) => a.token!);
}

export function isApprovalQuestion(session: { card: QuestionCard; step: () => number } | null): boolean {
  if (!session) return false;
  const prompt = session.card.questions[session.step()];
  return prompt ? needsListedChoice(prompt) : false;
}

export function takeQuestionAttachmentsForScope(
  scope: string,
): { ok: false } | { ok: true; tokens: string[]; clear: () => void } {
  const current = pendingAttachmentsFor(scope);
  if (current.some((a) => a.error)) {
    showToast(t("storeSessions.uploadFailedBeforeSend"));
    return { ok: false };
  }
  if (current.some((a) => a.uploading)) {
    showToast(t("storeSessions.waitUpload"));
    return { ok: false };
  }
  const tokens = readyAttachmentTokensFor(current);
  return {
    ok: true,
    tokens,
    clear: () => {
      if (current.length > 0) setPendingAttachmentsFor(scope, []);
    },
  };
}

export function submitQuestionAnswerWithAttachments(input: {
  session: { submit: (typed: string, attachments?: readonly string[]) => boolean };
  typed: string;
  scope: string;
  clearDraft: () => void;
}): boolean {
  const prepared = takeQuestionAttachmentsForScope(input.scope);
  if (!prepared.ok) return false;
  if (!input.session.submit(input.typed, prepared.tokens)) return false;
  prepared.clear();
  input.clearDraft();
  return true;
}
