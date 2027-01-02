import { cleanup, effect, keymap, signal, untracked, View, type ViewRef } from "nsh";
import { t } from "../../i18n";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import { composerBottomControlsWidth } from "../../lib/composer-shared-behavior";
import { askAttachmentScope, asksApproval, needsListedChoice } from "../../lib/pending-question";
import { resolveQuestionComposerTarget, type ComposerInputTarget } from "../../lib/question-composer-mode";
import { resolveActiveShortcutTarget, type WindowShortcutTarget } from "../../lib/window-shortcuts";
import {
  pendingAttachmentsFor,
  pickAndUploadFiles,
  pickAndUploadImages,
  uploadDroppedUris,
  uploadPastedFiles,
} from "../../store/app-store";
import { createComposerEditor, type ComposerEditorSession } from "../../ui/composer-editor";
import { ComposerPlusMenu } from "./ConversationMenus";
import { PendingAttachments } from "./MessageAttachments";
import { QuestionActions, type QuestionSession } from "./QuestionPanel";
import { SharedComposerShell } from "./SharedComposerShell";

export type QuestionPastePayload = Parameters<typeof uploadPastedFiles>[0];

export interface QuestionComposerBridge {
  editor: ComposerEditorSession;
  activeQuestion: () => QuestionSession | null;
  effectiveTarget: () => ComposerInputTarget;
  editingQuestion: () => boolean;
  busy: () => boolean;
  editorFocused: () => boolean;
  composerWidth: () => number;
  composerRef: () => ViewRef | undefined;
  onFocusIn: () => void;
  onFocusOut: () => void;
  blurEditor: () => void;
  toggleMode: () => void;
  activateQuestionMode: () => void;
  askScope: () => string;
  canAttach: () => boolean;
  attachments: () => ReturnType<typeof pendingAttachmentsFor>;
  hasQuestionDraft: () => boolean;
  chatHasDraft: () => boolean;
  placeholder: () => string;
  singleRow: () => boolean;
  submitQuestion: () => void;
  onPasteFiles: (paste: QuestionPastePayload) => void;
  onDropUris: (uris: readonly string[]) => void;
  focusActiveEditor: () => void;
  shellProps: {
    inputTestID: string;
    session: ComposerEditorSession;
    onPasteFiles: (paste: QuestionPastePayload) => void;
    onFocusIn: () => void;
    onFocusOut: () => void;
    canSend: false;
    running: false;
    hideSend: true;
    onSend: () => void;
  };
}

export function createQuestionComposerBridge(input: {
  question: () => QuestionSession | null;
  chatEditor: () => ComposerEditorSession;
  chatHasDraft: () => boolean;
  composerWidth: () => number;
  composerRef: () => ViewRef | undefined;
  canBindTab: () => boolean;
  shortcutTargetKind?: WindowShortcutTarget["kind"];
}): QuestionComposerBridge {
  const editorFocused = signal(false);

  const questionEditor = createComposerEditor(
    () => submitQuestion(),
    (next) => {
      const q = untracked(input.question);
      if (q && !q.collapsed()) q.setDraft(next);
    },
  );

  const effectiveTarget = (): ComposerInputTarget => {
    const q = input.question();
    return resolveQuestionComposerTarget({
      hasQuestion: Boolean(q),
      collapsed: Boolean(q?.collapsed()),
    });
  };

  const editingQuestion = () => effectiveTarget() === "question";

  const activeQuestion = () => (editingQuestion() ? input.question() : null);

  const focusActiveEditor = () => {
    queueMicrotask(() => {
      if (untracked(editingQuestion)) questionEditor.editor.focus();
      else input.chatEditor().editor.focus();
    });
  };

  const toggleMode = () => {
    const q = untracked(input.question);
    if (!q) return;
    const nextCollapsed = !untracked(q.collapsed);
    q.setCollapsed(nextCollapsed);
    editorFocused.set(false);
    queueMicrotask(() => {
      if (nextCollapsed) input.chatEditor().editor.focus();
      else questionEditor.editor.focus();
    });
  };

  const activateQuestionMode = () => {
    const q = untracked(input.question);
    if (!q) return;
    if (untracked(q.collapsed)) q.setCollapsed(false);
    queueMicrotask(() => questionEditor.editor.focus());
  };

  const blurEditor = () => {
    editorFocused.set(false);
    questionEditor.editor.blur();
  };

  effect(() => {
    const q = activeQuestion();
    if (!q) {
      if (untracked(editorFocused)) queueMicrotask(() => editorFocused.set(false));
      return;
    }
    const expected = q.draft();
    if (untracked(questionEditor.text) !== expected) {
      questionEditor.setText(expected);
    }
  });

  effect(() => {
    if (!input.question() || !input.canBindTab()) return;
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
    const q = activeQuestion();
    return q ? askAttachmentScope(q.card.requestId, q.step()) : "";
  };

  const currentPrompt = () => {
    const q = activeQuestion();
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

  const hasQuestionDraft = () => {
    const q = input.question();
    if (!q) return false;
    const scope = askAttachmentScope(q.card.requestId, q.step());
    return q.draft().trim().length > 0 || pendingAttachmentsFor(scope).length > 0;
  };

  const placeholder = () => {
    const q = activeQuestion();
    const p = currentPrompt();
    if (!q || !p) return "";
    if (q.reviseLabel()) return t("convPane.placeholderRevise");
    if (asksApproval(p)) return t("approval.placeholder");
    return p.options.length > 0 ? t("convPane.placeholderQuestionOptions") : t("convPane.placeholderQuestion");
  };

  const singleRow = () =>
    !composerNeedsTwoRows({
      draft: questionEditor.text(),
      placeholder: placeholder(),
      composerWidth: input.composerWidth(),
      controlsWidth: composerBottomControlsWidth({
        hasContextRing: false,
        hasVoiceButton: false,
        question: activeQuestion(),
        modelLabel: "",
        hasModelChoice: false,
        thinkingLevels: null,
      }),
      attachments: attachments().length,
      voiceActive: false,
    });

  const busy = () => Boolean(activeQuestion()?.busy());

  const onFocusIn = () => editorFocused.set(true);
  const onFocusOut = () => editorFocused.set(false);

  const submitQuestion = () => {
    const q = untracked(activeQuestion);
    if (!q) return;
    q.submit();
  };

  const onPasteFiles = (paste: QuestionPastePayload) => {
    const scope = untracked(askScope);
    if (scope && untracked(canAttach)) void uploadPastedFiles(paste, scope);
  };

  const onDropUris = (uris: readonly string[]) => {
    const scope = untracked(askScope);
    if (scope && untracked(canAttach)) void uploadDroppedUris(uris, scope);
  };

  const shellProps = {
    inputTestID: "question-input",
    session: questionEditor,
    onPasteFiles,
    onFocusIn,
    onFocusOut,
    canSend: false as const,
    running: false as const,
    hideSend: true as const,
    onSend: submitQuestion,
  };

  return {
    editor: questionEditor,
    activeQuestion,
    effectiveTarget,
    editingQuestion,
    busy,
    editorFocused,
    composerWidth: input.composerWidth,
    composerRef: input.composerRef,
    onFocusIn,
    onFocusOut,
    blurEditor,
    toggleMode,
    activateQuestionMode,
    askScope,
    canAttach,
    attachments,
    hasQuestionDraft,
    chatHasDraft: input.chatHasDraft,
    placeholder,
    singleRow,
    submitQuestion,
    onPasteFiles,
    onDropUris,
    focusActiveEditor,
    shellProps,
  };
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
  triggerTestID?: string;
  popoverTestID?: string;
}) {
  return (
    <If when={props.bridge.canAttach()}>
      <ComposerPlusMenu
        quiet={false}
        popupWidth={props.bridge.composerWidth()}
        composer={props.bridge.composerRef}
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

export function QuestionComposerControls(props: { bridge: QuestionComposerBridge }) {
  return (
    <If when={props.bridge.activeQuestion()}>
      {(q) => (
        <View class="shrink-0 flex-row items-center">
          <QuestionActions session={q()} onAnswer={props.bridge.submitQuestion} />
        </View>
      )}
    </If>
  );
}

export function QuestionComposerShell(props: {
  bridge: QuestionComposerBridge;
  testID: string;
  sendTestID: string;
  surfaceRef: (ref: ViewRef) => void;
}) {
  return (
    <SharedComposerShell
      testID={props.testID}
      sendTestID={props.sendTestID}
      surfaceRef={props.surfaceRef}
      {...props.bridge.shellProps}
      placeholder={props.bridge.placeholder()}
      busy={props.bridge.busy()}
      singleRow={props.bridge.singleRow()}
      header={<QuestionComposerAttachments bridge={props.bridge} />}
      leading={<QuestionComposerLeading bridge={props.bridge} />}
      controls={<QuestionComposerControls bridge={props.bridge} />}
    />
  );
}
