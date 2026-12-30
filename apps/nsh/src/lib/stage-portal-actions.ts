import type { ActiveView, MessageArrival } from "../api/types";
import { parseSideChatCommand } from "./btw-command";
import { shouldRestoreClearedQuote, withOptionalQuote } from "./composer-shared-behavior";
import { consumeDirtyReplyContext } from "./reply-ui/memory";
import { learnCorrections } from "./voice-vocab";
import { submitQuestionAnswerWithAttachments } from "./question-answer-attachments";
import {
  MAIN_ATTACHMENT_SCOPE,
  activeView,
  openSideChatTab,
  quotedSnippet,
  rightExpanded,
  sameView,
  selectView,
  submitMessageToTarget,
  uploadDroppedUris,
  uploadPastedFiles,
} from "../store/app-store";

export interface StagePortalQuestionLike {
  submit: (typed: string, attachments?: readonly string[]) => boolean;
  collapsed?: () => boolean;
}

export interface StagePortalVoiceLike {
  consumeLastVoiceText: () => string | null;
}

export function submitStagePortalDraft(input: {
  targetView: ActiveView;
  draftScope: string;
  words: string;
  canSend: boolean;
  running: boolean;
  sending: boolean;
  question: StagePortalQuestionLike | null;
  quickQuestion: boolean;
  quote: { msgId: string; text: string } | null;
  voice: StagePortalVoiceLike;
  mode?: MessageArrival;
  clearDraft: () => void;
  sendAndEmpty: (submit: () => Promise<boolean>) => Promise<boolean>;
  onBeforeSend?: () => void;
}): Promise<boolean> {
  return runSubmitStagePortalDraft(input);
}

async function runSubmitStagePortalDraft(input: {
  targetView: ActiveView;
  draftScope: string;
  words: string;
  canSend: boolean;
  running: boolean;
  sending: boolean;
  question: StagePortalQuestionLike | null;
  quickQuestion: boolean;
  quote: { msgId: string; text: string } | null;
  voice: StagePortalVoiceLike;
  mode?: MessageArrival;
  clearDraft: () => void;
  sendAndEmpty: (submit: () => Promise<boolean>) => Promise<boolean>;
  onBeforeSend?: () => void;
}): Promise<boolean> {
  const questionCollapsed = Boolean(input.question?.collapsed?.());
  if (input.question && !questionCollapsed && (!input.quickQuestion || input.canSend)) {
    submitQuestionAnswerWithAttachments({
      session: input.question,
      typed: input.words,
      scope: MAIN_ATTACHMENT_SCOPE,
      clearDraft: input.clearDraft,
    });
    return true;
  }
  if (!input.canSend || input.sending) return false;
  const sideChat = parseSideChatCommand(input.words);
  if (sideChat.isSideChat) {
    return input.sendAndEmpty(() =>
      openSideChatTab({ initialPrompt: sideChat.question, scope: input.draftScope }),
    );
  }
  const lastVoice = input.voice.consumeLastVoiceText();
  if (lastVoice) learnCorrections(lastVoice, input.words);
  const replyState = consumeDirtyReplyContext(input.draftScope);
  const body = withOptionalQuote(input.quote?.text, input.words);
  const defaultArrival: MessageArrival = input.targetView.kind === "worker" ? "steer" : "interrupt";
  const arrival: MessageArrival | undefined = input.running ? (input.mode ?? defaultArrival) : undefined;
  input.onBeforeSend?.();
  if (input.quote) quotedSnippet.set(null);
  const sent = await input.sendAndEmpty(() =>
    submitMessageToTarget(
      input.targetView,
      body,
      arrival,
      replyState,
      questionCollapsed ? { deferQuestions: true } : undefined,
    ),
  );
  if (
    input.quote &&
    shouldRestoreClearedQuote({ ok: sent, currentQuotePresent: Boolean(quotedSnippet()) })
  ) {
    quotedSnippet.set(input.quote);
  }
  if (sent && rightExpanded() && !sameView(input.targetView, activeView())) {
    selectView(input.targetView);
  }
  return sent;
}

export function syncViewForStageTail(targetView: ActiveView): void {
  if (!sameView(targetView, activeView())) {
    selectView(targetView);
  }
}

export function uploadStagePastedFiles(paste: Parameters<typeof uploadPastedFiles>[0]): void {
  void uploadPastedFiles(paste);
}

export function uploadStageDroppedUris(uris: readonly string[]): void {
  void uploadDroppedUris(uris);
}
