import { cleanup, effect, keymap, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import { composerBottomControlsWidth } from "../../lib/composer-shared-behavior";
import { askAttachmentScope, asksApproval, needsListedChoice } from "../../lib/pending-question";
import {
  buildComposerModeHintText,
  type ComposerInputTarget,
  resolveEffectiveComposerTarget,
  toggleComposerTarget,
} from "../../lib/question-composer-mode";
import { resolveActiveShortcutTarget, type WindowShortcutTarget } from "../../lib/window-shortcuts";
import {
  pendingAttachmentsFor,
  pickAndUploadFiles,
  pickAndUploadImages,
  uploadPastedFiles,
} from "../../store/app-store";
import { createComposerEditor, type ComposerEditorSession } from "../../ui/composer-editor";
import { ComposerPlusMenu } from "./ConversationMenus";
import { PendingAttachments } from "./MessageAttachments";
import { QuestionActions, type QuestionSession } from "./QuestionPanel";

export type QuestionPastePayload = Parameters<typeof uploadPastedFiles>[0];

export interface QuestionComposerBridge {
  editor: ComposerEditorSession;
  mode: () => ComposerInputTarget;
  effectiveTarget: () => ComposerInputTarget;
  editingQuestion: () => boolean;
  editorFocused: () => boolean;
  onFocusIn: () => void;
  onFocusOut: () => void;
  blurEditor: () => void;
  toggleMode: () => void;
  activateQuestionMode: () => void;
  askScope: () => string;
  canAttach: () => boolean;
  attachments: () => ReturnType<typeof pendingAttachmentsFor>;
  placeholder: () => string;
  singleRow: (composerWidth: number) => boolean;
  hintText: () => string;
  submitQuestion: () => void;
  onPasteFiles: (paste: QuestionPastePayload) => void;
  focusActiveEditor: () => void;
}

export function createQuestionComposerBridge(input: {
  activeQuestion: () => QuestionSession | null;
  chatEditor: () => ComposerEditorSession;
  chatHasDraft: () => boolean;
  canBindTab: () => boolean;
  shortcutTargetKind?: WindowShortcutTarget["kind"];
}): QuestionComposerBridge {
  const preferredMode = signal<ComposerInputTarget>("question");
  const editorFocused = signal(false);
  let lastRequestId: string | null = null;
  let lastStep = -1;

  const questionEditor = createComposerEditor(
    () => submitQuestion(),
    (next) => {
      const q = untracked(input.activeQuestion);
      if (q) q.setDraft(next);
    },
  );

  const effectiveTarget = (): ComposerInputTarget =>
    resolveEffectiveComposerTarget({
      hasActiveQuestion: Boolean(input.activeQuestion()),
      preferred: preferredMode(),
    });

  const editingQuestion = () => effectiveTarget() === "question";

  const focusActiveEditor = () => {
    queueMicrotask(() => {
      if (untracked(editingQuestion)) questionEditor.editor.focus();
      else input.chatEditor().editor.focus();
    });
  };

  const toggleMode = () => {
    if (!untracked(input.activeQuestion)) return;
    preferredMode.set(toggleComposerTarget(untracked(preferredMode)));
    editorFocused.set(false);
    focusActiveEditor();
  };

  const activateQuestionMode = () => {
    if (!untracked(input.activeQuestion)) return;
    preferredMode.set("question");
    queueMicrotask(() => questionEditor.editor.focus());
  };

  const blurEditor = () => {
    editorFocused.set(false);
    questionEditor.editor.blur();
  };

  effect(() => {
    const q = input.activeQuestion();
    const requestId = q?.card.requestId ?? null;
    if (!q) {
      lastRequestId = null;
      lastStep = -1;
      editorFocused.set(false);
      return;
    }
    const step = q.step();
    if (requestId !== lastRequestId) {
      preferredMode.set("question");
      lastRequestId = requestId;
      lastStep = step;
    } else if (step !== lastStep) {
      lastStep = step;
    }
    const expected = q.draft();
    if (untracked(questionEditor.text) !== expected) {
      questionEditor.setText(expected);
    }
  });

  effect(() => {
    if (!input.activeQuestion() || !input.canBindTab()) return;
    cleanup(
      keymap.bind(
        {
          tab: () => {
            if (!untracked(input.canBindTab)) return;
            if (input.shortcutTargetKind) {
              const active = resolveActiveShortcutTarget();
              if (active !== null && active.kind !== input.shortcutTargetKind) return;
            }
            toggleMode();
          },
        },
        { when: "always", overFocused: true },
      ),
    );
  });

  const askScope = () => {
    const q = input.activeQuestion();
    return q ? askAttachmentScope(q.card.requestId, q.step()) : "";
  };

  const currentPrompt = () => {
    const q = input.activeQuestion();
    if (!q) return null;
    const idx = Math.min(q.step(), Math.max(0, q.card.questions.length - 1));
    return q.card.questions[idx] ?? null;
  };

  const canAttach = () => {
    const p = currentPrompt();
    return Boolean(p && !needsListedChoice(p));
  };

  const attachments = () => {
    const scope = askScope();
    return scope ? pendingAttachmentsFor(scope) : [];
  };

  const placeholder = () => {
    const q = input.activeQuestion();
    const p = currentPrompt();
    if (!q || !p) return "";
    if (q.reviseLabel()) return t("convPane.placeholderRevise");
    if (asksApproval(p)) return t("approval.placeholder");
    return p.options.length > 0 ? t("convPane.placeholderQuestionOptions") : t("convPane.placeholderQuestion");
  };

  const singleRow = (composerWidth: number) =>
    !composerNeedsTwoRows({
      draft: questionEditor.text(),
      placeholder: placeholder(),
      composerWidth,
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: false,
        hasVoiceButton: false,
        question: input.activeQuestion(),
        modelLabel: "",
        hasModelChoice: false,
        thinkingLevel: null,
      }),
      attachments: attachments().length,
      voiceActive: false,
    });

  const submitQuestion = () => {
    const q = untracked(input.activeQuestion);
    if (!q) return;
    q.submit();
  };

  const hintText = () => {
    const target = effectiveTarget();
    const q = input.activeQuestion();
    const questionHasDraft = Boolean(q && (q.draft().trim().length > 0 || attachments().length > 0));
    return buildComposerModeHintText({
      target,
      otherHasDraft: target === "question" ? input.chatHasDraft() : questionHasDraft,
      answeringLabel: t("question.modeAnswering"),
      chatLabel: t("question.modeChat"),
      switchToChatLabel: t("question.modeSwitchToChat"),
      switchToQuestionLabel: t("question.modeSwitchToQuestion"),
      otherDraftLabel: target === "question" ? t("question.modeChatDraftSaved") : t("question.modeQuestionDraftSaved"),
    });
  };

  const onPasteFiles = (paste: QuestionPastePayload) => {
    const scope = untracked(askScope);
    if (scope && untracked(canAttach)) void uploadPastedFiles(paste, scope);
  };

  return {
    editor: questionEditor,
    mode: preferredMode,
    effectiveTarget,
    editingQuestion,
    editorFocused,
    onFocusIn: () => editorFocused.set(true),
    onFocusOut: () => editorFocused.set(false),
    blurEditor,
    toggleMode,
    activateQuestionMode,
    askScope,
    canAttach,
    attachments,
    placeholder,
    singleRow,
    hintText,
    submitQuestion,
    onPasteFiles,
    focusActiveEditor,
  };
}

export function ComposerModeHint(props: { bridge: QuestionComposerBridge }) {
  return (
    <Button
      testID="composer-mode-hint"
      onPress={props.bridge.toggleMode}
      class="self-start rounded-md px-2 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
    >
      <Text class="text-[11px] leading-[15px] text-muted-foreground/75" style={{ numberOfLines: 1 }}>
        {props.bridge.hintText()}
      </Text>
    </Button>
  );
}

export function QuestionComposerAttachments(props: { bridge: QuestionComposerBridge }) {
  return (
    <If when={props.bridge.canAttach() && props.bridge.attachments().length > 0}>
      <PendingAttachments
        files={props.bridge.attachments()}
        scope={props.bridge.askScope()}
        testID="question-pending-attachments"
      />
    </If>
  );
}

export function QuestionComposerLeading(props: {
  bridge: QuestionComposerBridge;
  popupWidth: number;
  composerRef: () => Parameters<typeof ComposerPlusMenu>[0]["composer"] extends () => infer R ? R : never;
  triggerTestID?: string;
  popoverTestID?: string;
}) {
  return (
    <If when={props.bridge.canAttach()}>
      <ComposerPlusMenu
        quiet={false}
        popupWidth={props.popupWidth}
        composer={props.composerRef}
        triggerTestID={props.triggerTestID ?? "question-attach-btn"}
        popoverTestID={props.popoverTestID ?? "question-plus-popover"}
        onPickFiles={() => {
          const scope = props.bridge.askScope();
          if (scope) void pickAndUploadFiles(scope);
        }}
        onPickImages={() => {
          const scope = props.bridge.askScope();
          if (scope) void pickAndUploadImages(scope);
        }}
      />
    </If>
  );
}

export function QuestionComposerControls(props: {
  question: QuestionSession;
  onAnswer: () => void;
}) {
  return <QuestionActions session={props.question} onAnswer={props.onAnswer} />;
}
