import {
  type Bounds,
  cleanup,
  Clipboard,
  computed,
  effect,
  keymap,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { openMacPermissionPane } from "../../api/auth-and-machines";
import { fetchComposerDraft, saveComposerDraft } from "../../api/cairn-client";
import { hasMarkdownList } from "../../lib/composer-doc";
import { ComposerDraftManager, draftScopeForView } from "../../lib/composer-drafts";
import { composerNeedsTwoRows } from "../../lib/composer-layout";
import { composerBottomControlsWidth } from "../../lib/composer-shared-behavior";
import { defaultEffortFor } from "../../lib/format";
import { mentionsAsText } from "../../lib/mentions";
import { answerFor, pendingQuestions } from "../../lib/pending-question";
import { createVoiceInput } from "../../lib/voice-input";
import type { WindowQuestionControls } from "../../lib/window-shortcuts";
import {
  activeView,
  appZoom,
  bootstrapData,
  chooseConversationModel,
  chooseServiceTier,
  chooseTaskModel,
  chooseTaskServiceTier,
  chooseTaskThinkingLevel,
  chooseThinkingLevel,
  conversationContext,
  coordinatorDraft,
  coordinatorModelChoice,
  currentModelMeta,
  hostConfig,
  messages,
  modelMetaOf,
  openSettings,
  pendingAttachments,
  quotedSnippet,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  sendingMessage,
  setSideChatModelOverride,
  settledQuestions,
  showToast,
  sideChatModelOverrideOf,
  submitMessage,
  taskModelChoiceOf,
} from "../../store/app-store";
import { isQuestionCollapsed } from "../../store/app-store/ui-state";
import type { QuestionSession } from "./QuestionPanel";
import { type ComposerEditorSession, createComposerEditor } from "../../ui/composer-editor";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { FILL } from "../../ui/surface-tokens";
import { InlineComposer } from "./InlineComposer";
import { ModelPickerControl, type PickerNotice } from "./ModelPickerControl";

export const modelPickerOpen = signal(false);

export interface StageComposerControl {
  focus: () => void;
  isFocused: () => boolean;
  appendText: (text: string) => void;
  setText: (text: string) => void;
  toggleModelPicker: () => void;
}

let composerSession: ComposerEditorSession | undefined;
let stageComposerControl: StageComposerControl | null = null;

type ManagedComposerPeer = {
  id: symbol;
  scope: () => string;
  applyExternal: (content: string) => void;
};

type ManagedDraftHub = {
  draftManager: ComposerDraftManager;
  peers: Set<ManagedComposerPeer>;
  sendingScopes: Map<string, string>;
};

let draftHub: ManagedDraftHub | null = null;

function acquireDraftHub(peer: ManagedComposerPeer): ManagedDraftHub {
  if (!draftHub) {
    const hub: ManagedDraftHub = {
      peers: new Set(),
      sendingScopes: new Map(),
      draftManager: new ComposerDraftManager({
        storage: Storage,
        transport: () => {
          const host = hostConfig();
          const teamId = bootstrapData()?.teamId;
          if (!host || !teamId) return null;
          return {
            load: (scope) => fetchComposerDraft(host, teamId, scope),
            save: (scope, content) => saveComposerDraft(host, teamId, scope, content),
          };
        },
        onDraft: (scope, content) => {
          if (hub.sendingScopes.has(scope)) return;
          for (const entry of hub.peers) {
            if (untracked(entry.scope) === scope) entry.applyExternal(content);
          }
        },
      }),
    };
    draftHub = hub;
  }
  draftHub.peers.add(peer);
  return draftHub;
}

function releaseDraftHub(hub: ManagedDraftHub, peer: ManagedComposerPeer): void {
  hub.peers.delete(peer);
  if (hub.peers.size === 0 && draftHub === hub) {
    hub.draftManager.dispose();
    draftHub = null;
  }
}

function editSharedDraft(
  hub: ManagedDraftHub,
  scope: string,
  content: string,
  senderId: symbol | null,
): void {
  hub.sendingScopes.delete(scope);
  hub.draftManager.edit(scope, content);
  for (const entry of hub.peers) {
    if (entry.id !== senderId && untracked(entry.scope) === scope) {
      entry.applyExternal(content);
    }
  }
}

function beginSharedSend(hub: ManagedDraftHub, scope: string, words: string): void {
  hub.sendingScopes.set(scope, words);
  hub.draftManager.beginSend(scope);
  for (const entry of hub.peers) {
    if (untracked(entry.scope) === scope) entry.applyExternal("");
  }
}

function clearSharedDraft(hub: ManagedDraftHub, scope: string): void {
  hub.sendingScopes.delete(scope);
  for (const entry of hub.peers) {
    if (untracked(entry.scope) === scope) entry.applyExternal("");
  }
  void hub.draftManager.clear(scope);
}

export function toWindowQuestionControls(
  session: QuestionSession | null,
  typed: string,
  blur: () => void,
  onAnswer: (session: QuestionSession) => void,
  attachments?: readonly string[],
): WindowQuestionControls | null {
  if (!session) return null;
  const prompt = session.card.questions[session.step()]!;
  const canSubmit = Boolean(
    session.reviseLabel() !== null ||
      answerFor(prompt, { typed, checked: session.checked(), highlighted: session.highlighted(), attachments }),
  );
  return {
    busy: session.busy(),
    typing: typed.trim().length > 0,
    canDismiss: session.canDismiss() || session.reviseLabel() !== null,
    canSubmit,
    optionCount: prompt.options.length,
    answer: () => onAnswer(session),
    dismiss: () => session.dismiss(),
    move: (by) => {
      blur();
      session.move(by);
    },
    pick: (idx) => {
      blur();
      session.pick(idx);
    },
  };
}

export function isMainComposerSingleRow(input: {
  draft: string;
  placeholder: string;
  composerWidth: number;
  voiceAvailable: boolean;
  voiceActive: boolean;
  question: QuestionSession | null;
}): boolean {
  return !composerNeedsTwoRows({
    draft: mentionsAsText(input.draft),
    placeholder: input.placeholder,
    composerWidth: input.composerWidth,
    controlsWidth: composerBottomControlsWidth({
      hasContextRing: Boolean(conversationContext()),
      hasVoiceButton: input.voiceAvailable,
      question: input.question,
      modelLabel: selectedModelLabel() || t("modelPicker.emptyDefault"),
      hasModelChoice: Boolean(selectedModelChoice()),
      thinkingLevel: selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null,
    }),
    attachments: pendingAttachments().length + (quotedSnippet() ? 1 : 0),
    voiceActive: input.voiceActive,
  });
}

export function registerStageComposer(control: StageComposerControl): () => void {
  stageComposerControl = control;
  return () => {
    if (stageComposerControl === control) stageComposerControl = null;
  };
}

export function toggleActiveModelPicker(): void {
  if (stageComposerControl) {
    stageComposerControl.toggleModelPicker();
    return;
  }
  modelPickerOpen.update((v) => !v);
}

export function focusComposer() {
  if (stageComposerControl) {
    stageComposerControl.focus();
    return;
  }
  composerSession?.editor.focus();
}

export function isComposerFocused(): boolean {
  if (stageComposerControl) return stageComposerControl.isFocused();
  return Boolean(composerSession?.editor.isFocused);
}

export function appendToComposer(text: string) {
  if (!text) return;
  if (stageComposerControl) {
    stageComposerControl.appendText(text);
    return;
  }
  if (!composerSession) return;
  const existing = composerSession.text();
  const sep = existing.length > 0 && !existing.endsWith("\n") && hasMarkdownList(text) ? "\n" : "";
  composerSession.setText(`${existing}${sep}${text}`);
  composerSession.editor.focus();
}

export function draftInComposer(text: string) {
  if (stageComposerControl) {
    stageComposerControl.setText(text);
    return;
  }
  composerSession?.setText(text);
  composerSession?.editor.focus();
}

export function createManagedComposer(
  onSubmit: () => void,
  onQueue?: () => void,
  lastSentMessage?: () => string | null,
  opts?: { scope?: () => string; registerMain?: boolean; isActive?: () => boolean },
) {
  const currentDraftScope = () => (opts?.scope ? opts.scope() : draftScopeForView(activeView()));
  const registerMain = opts?.registerMain !== false;
  const isActive = opts?.isActive ?? (() => true);
  const peerId = Symbol("managed-composer");
  let lastKnownText = "";
  const rawComposer = createComposerEditor(
    onSubmit,
    (next) => {
      if (!untracked(isActive)) return;
      if (next === lastKnownText) return;
      lastKnownText = next;
      editSharedDraft(hub, untracked(currentDraftScope), next, peerId);
    },
    onQueue,
    () => {
      const last = lastSentMessage ? untracked(lastSentMessage) : null;
      if (!last) return;
      const scope = untracked(currentDraftScope);
      peer.applyExternal(last);
      editSharedDraft(hub, scope, last, peerId);
    },
  );
  const composer: ComposerEditorSession = {
    ...rawComposer,
    setText: (next) => {
      lastKnownText = next;
      rawComposer.setText(next);
    },
  };
  const peer: ManagedComposerPeer = {
    id: peerId,
    scope: currentDraftScope,
    applyExternal: (content) => {
      lastKnownText = content;
      if (untracked(rawComposer.text) !== content) {
        rawComposer.setText(content);
      }
    },
  };
  const hub = acquireDraftHub(peer);
  const draftManager = hub.draftManager;
  cleanup(() => releaseDraftHub(hub, peer));
  if (registerMain) composerSession = composer;
  const transportKey = computed(() => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId ?? "";
    return host && teamId ? `${host.url}|${teamId}` : "";
  });
  effect(() => {
    if (!isActive()) return;
    const scope = currentDraftScope();
    void transportKey();
    void draftManager.activate(scope);
  });
  effect(() => {
    if (!registerMain) return;
    const seed = coordinatorDraft();
    if (seed === null || currentDraftScope() !== "chief") return;
    void draftManager.activate("chief").then(() => {
      if (untracked(coordinatorDraft) !== seed) return;
      coordinatorDraft.set(null);
      const text = [untracked(composer.text).trim(), seed].filter(Boolean).join("\n\n");
      peer.applyExternal(text);
      editSharedDraft(hub, "chief", text, peerId);
      focusComposer();
    });
  });
  const sendAndEmpty = async (submit: () => Promise<boolean>): Promise<boolean> => {
    const scope = untracked(currentDraftScope);
    const words = untracked(composer.text);
    const nothingNewTyped = () => untracked(currentDraftScope) === scope && !untracked(composer.text);
    beginSharedSend(hub, scope, words);
    const sent = await submit();
    if (sent && (nothingNewTyped() || untracked(currentDraftScope) !== scope)) {
      hub.sendingScopes.delete(scope);
      void draftManager.clear(scope);
    } else if (!sent && nothingNewTyped()) {
      hub.sendingScopes.delete(scope);
      draftManager.endSend(scope);
      editSharedDraft(hub, scope, words, null);
    } else {
      hub.sendingScopes.delete(scope);
      draftManager.endSend(scope);
    }
    return sent;
  };
  const clearCurrentDraft = () => {
    clearSharedDraft(hub, untracked(currentDraftScope));
  };
  return { composer, draftManager, currentDraftScope, sendAndEmpty, clearCurrentDraft };
}

export function ModelPickerPopover(props: {
  notice?: () => PickerNotice | null;
  iconOnly?: boolean;
  open?: () => boolean;
  onOpenChange?: (open: boolean) => void;
  popoverTestID?: string;
  triggerTestID?: string;
  showQuota?: boolean;
  placement?: "top" | "bottom";
  offset?: number;
  renderTrigger?: Parameters<typeof ModelPickerControl>[0]["renderTrigger"];
}) {
  return (
    <ModelPickerControl
      iconOnly={props.iconOnly}
      notice={props.notice ? props.notice() : null}
      open={props.open ? props.open() : modelPickerOpen()}
      onOpenChange={(open) => (props.onOpenChange ? props.onOpenChange(open) : modelPickerOpen.set(open))}
      selectedProvider={selectedModelChoice()?.provider}
      selectedModelId={selectedModelChoice()?.modelId}
      selectedLabel={selectedModelLabel() || selectedModelChoice()?.label || selectedModelChoice()?.modelId || t("composer.selectModel")}
      unset={!selectedModelChoice()}
      selectedEffort={selectedThinkingLevel() ?? null}
      thinkingLevels={currentModelMeta()?.thinkingLevels}
      thinkingDefault={currentModelMeta()?.thinkingDefault}
      placement={props.placement ?? "top"}
      align="end"
      zoom={appZoom()}
      offset={props.offset ?? 14}
      popoverTestID={props.popoverTestID ?? "model-picker-browser"}
      showQuota={props.showQuota}
      triggerTestID={props.triggerTestID ?? "model-picker-trigger"}
      renderTrigger={props.renderTrigger}
      onSetupModel={() => openSettings("models", { addProvider: true })}
      onChooseModel={(m) => {
        void chooseConversationModel(
          m.provider,
          m.modelId,
          m.label,
          defaultEffortFor(m.thinkingLevels, m.thinkingDefault),
        );
      }}
      onChooseEffort={(lv) => {
        void chooseThinkingLevel(lv);
      }}
      selectedTier={selectedModelChoice()?.serviceTier}
      onChooseTier={(tier) => {
        void chooseServiceTier(tier);
      }}
    />
  );
}

export function TaskModelPicker(props: { todoId: string; notice?: () => PickerNotice | null; iconOnly?: boolean }) {
  const open = signal(false);
  const choice = () => taskModelChoiceOf(props.todoId);
  const meta = () => modelMetaOf(choice());
  return (
    <ModelPickerControl
      iconOnly={props.iconOnly}
      notice={props.notice?.() ?? null}
      open={open()}
      onOpenChange={(next) => open.set(next)}
      selectedProvider={choice()?.provider}
      selectedModelId={choice()?.modelId}
      selectedLabel={choice()?.label || choice()?.modelId || t("composer.selectModel")}
      unset={!choice()}
      selectedEffort={choice()?.thinkingLevel ?? null}
      thinkingLevels={meta()?.thinkingLevels}
      thinkingDefault={meta()?.thinkingDefault}
      placement="top"
      align="end"
      zoom={appZoom()}
      offset={14}
      popoverTestID="task-model-picker-browser"
      triggerTestID="task-model-picker-trigger"
      onSetupModel={() => openSettings("models", { addProvider: true })}
      onChooseModel={(m) => {
        void chooseTaskModel(
          props.todoId,
          m.provider,
          m.modelId,
          m.label,
          defaultEffortFor(m.thinkingLevels, m.thinkingDefault),
        );
      }}
      onChooseEffort={(lv) => {
        void chooseTaskThinkingLevel(props.todoId, lv);
      }}
      selectedTier={choice()?.serviceTier}
      onChooseTier={(tier) => {
        void chooseTaskServiceTier(props.todoId, tier);
      }}
    />
  );
}

export function SideChatModelPicker(props: { scope: () => string; iconOnly?: boolean }) {
  const open = signal(false);
  const inheritedChoice = () => {
    const s = props.scope();
    if (s.startsWith("todo:")) {
      return taskModelChoiceOf(s.slice("todo:".length)) ?? coordinatorModelChoice() ?? selectedModelChoice();
    }
    return coordinatorModelChoice() ?? selectedModelChoice();
  };
  const choice = () => sideChatModelOverrideOf(props.scope()) ?? inheritedChoice();
  const meta = () => modelMetaOf(choice());
  return (
    <ModelPickerControl
      iconOnly={props.iconOnly}
      open={open()}
      onOpenChange={(next) => open.set(next)}
      selectedProvider={choice()?.provider}
      selectedModelId={choice()?.modelId}
      selectedLabel={choice()?.label || choice()?.modelId || t("composer.selectModel")}
      unset={!choice()}
      selectedEffort={choice()?.thinkingLevel ?? null}
      thinkingLevels={meta()?.thinkingLevels}
      thinkingDefault={meta()?.thinkingDefault}
      placement="top"
      align="end"
      zoom={appZoom()}
      offset={14}
      popoverTestID="side-chat-model-picker-browser"
      triggerTestID="side-chat-model-picker-trigger"
      onSetupModel={() => openSettings("models", { addProvider: true })}
      onChooseModel={(m) => {
        setSideChatModelOverride(props.scope(), {
          provider: m.provider,
          modelId: m.modelId,
          label: m.label,
          thinkingLevel: defaultEffortFor(m.thinkingLevels, m.thinkingDefault),
          serviceTier: null,
        });
      }}
      onChooseEffort={(lv) => {
        const cur = choice();
        if (!cur) return;
        setSideChatModelOverride(props.scope(), { ...cur, thinkingLevel: lv });
      }}
      selectedTier={choice()?.serviceTier}
      onChooseTier={(tier) => {
        const cur = choice();
        if (!cur) return;
        setSideChatModelOverride(props.scope(), { ...cur, serviceTier: tier });
      }}
    />
  );
}

export function ComposerQuoteChip(props?: {
  quote?: () => { msgId: string; text: string } | null;
  onClear?: () => void;
}) {
  const current = () => (props?.quote ? props.quote() : quotedSnippet());
  const clear = () => {
    if (props?.onClear) props.onClear();
    else quotedSnippet.set(null);
  };
  return (
    <If when={current()}>
      {(q) => (
        <View
          testID="composer-quote"
          style={{ borderCurve: "continuous" }}
          class="self-start max-w-full min-w-0 flex-row items-center gap-1.5 rounded-[12px] bg-foreground/[0.06] py-1 pl-2.5 pr-1"
        >
          <Icon name="quote" size={16} tone="muted" />
          <Text class="min-w-0 shrink text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {q().text}
          </Text>
          <Button
            testID="composer-quote-clear"
            accessibilityLabel={t("composer.removeQuoteLabel")}
            onPress={clear}
            class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        </View>
      )}
    </If>
  );
}

export function SelectionCommentOverlay(props: {
  source?: string;
  area: { left: number; width: number };
  busy?: () => boolean;
  onSend?: (quotedText: string, note: string) => Promise<boolean>;
  testID?: string;
}) {
  const source = () => props.source ?? "main";
  const commentTarget = signal<{ source: string; text: string; pageBounds?: Bounds } | null>(null);
  const commentFocused = signal(false);
  const sendAction = useFallibleAction({ resetOn: () => commentTarget()?.text ?? "" });
  const close = () => {
    commentEditor.setText("");
    commentFocused.set(false);
    commentTarget.set(null);
    sendAction.clearError();
  };
  const sendSelectionComment = async () => {
    const target = commentTarget();
    const note = commentEditor.text().trim();
    const isBusy = (props.busy ? props.busy() : sendingMessage()) || sendAction.pending();
    if (!target || !note || isBusy) return;
    if (selectionQuote()?.source === target.source) selectionQuote.set(null);
    const deferQuestions = pendingQuestions(messages(), settledQuestions()).some((card) =>
      isQuestionCollapsed(card.requestId),
    );
    const sent = await sendAction.run(
      async () => {
        const ok = props.onSend
          ? await props.onSend(target.text, note)
          : await submitMessage(`> ${target.text.replace(/\n/g, "\n> ")}\n\n${note}`, undefined, undefined, {
              includeComposerAttachments: false,
              ...(deferQuestions ? { deferQuestions: true } : {}),
            });
        return ok ? { ok: true } : { ok: false, error: t("attachments.sendFailedOffline") };
      },
      { fallbackError: t("attachments.sendFailedOffline") },
    );
    if (sent) close();
    else if (!untracked(commentTarget)) {
      commentTarget.set(target);
      commentEditor.setText(note);
    }
  };
  const commentEditor = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
      else void sendSelectionComment();
    },
    () => {},
  );
  const voice = createVoiceInput({
    editor: commentEditor.editor,
    host: () => hostConfig(),
    teamId: () => bootstrapData()?.teamId,
    machines: () => bootstrapData()?.machines ?? [],
    onProblem: (problem) =>
      showToast(problem.message, {
        tone: "warn",
        action: problem.settings
          ? {
              label: t("convPane.openSettings"),
              testID: "selection-comment-voice-open-settings",
              onPress: () => void openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);
  const note = commentEditor.text;
  effect(() => {
    const sel = selectionQuote();
    if (sel && sel.source === source()) {
      if (untracked(commentTarget) !== sel) {
        queueMicrotask(() => {
          if (untracked(selectionQuote) === sel) commentTarget.set(sel);
        });
      }
      cleanup(
        keymap.bind(
          "mod+c",
          () => {
            if (untracked(note).length === 0) void Clipboard.writeText(sel.text);
          },
          { when: "always", passThrough: true },
        ),
      );
      return;
    }
    if (!untracked(commentFocused) && untracked(note).trim().length === 0 && untracked(commentTarget) !== null) {
      queueMicrotask(() => {
        if (
          !untracked(commentFocused) &&
          untracked(note).trim().length === 0 &&
          untracked(selectionQuote)?.source !== source()
        ) {
          commentTarget.set(null);
        }
      });
    }
  });

  return (
    <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
      {(sel) => (
        <>
          <InlineComposer
            testID={props.testID ?? "selection-comment"}
            session={commentEditor}
            at={sel().pageBounds!}
            area={props.area}
            placement="top"
            autoFocus={false}
            onFocusIn={() => commentFocused.set(true)}
            onFocusOut={() => commentFocused.set(false)}
            placeholder={voice.active() ? t("convPane.placeholderListening") : t("composer.quotePlaceholder")}
            busy={(props.busy ? props.busy() : sendingMessage()) || sendAction.pending()}
            voice={voice}
            onSend={() => void sendSelectionComment()}
            onClose={close}
          />
          <View style={{ position: "absolute", left: props.area.left, width: props.area.width, bottom: 16, pointerEvents: "box-none" }} class="items-center px-4">
            <InlineErrorSlot
              testID="selection-comment-error"
              compact
              message={sendAction.error()}
              onRetry={() => void sendSelectionComment()}
              onDismiss={sendAction.clearError}
            />
          </View>
        </>
      )}
    </If>
  );
}
