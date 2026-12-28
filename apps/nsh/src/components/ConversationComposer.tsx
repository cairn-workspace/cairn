import {
  type Bounds,
  cleanup,
  Clipboard,
  effect,
  keymap,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import { ComposerDraftManager, draftScopeForView } from "../lib/composer-drafts";
import { defaultEffortFor } from "../lib/format";
import { createVoiceInput } from "../lib/voice-input";
import {
  activeView,
  appZoom,
  bootstrapData,
  chooseConversationModel,
  chooseServiceTier,
  chooseThinkingLevel,
  coordinatorDraft,
  currentModelMeta,
  hostConfig,
  openSettings,
  quotedSnippet,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  sendingMessage,
  showToast,
  submitMessage,
} from "../store/app-store";
import { type ComposerEditorSession, createComposerEditor } from "../ui/composer-editor";
import { Icon } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";
import { InlineComposer } from "./InlineComposer";
import { ModelPickerControl, type PickerNotice } from "./ModelPickerControl";

export const modelPickerOpen = signal(false);

let composerSession: ComposerEditorSession | undefined;

export function focusComposer() {
  composerSession?.editor.focus();
}

export function isComposerFocused(): boolean {
  return Boolean(composerSession?.editor.isFocused);
}

export function appendToComposer(text: string) {
  if (!composerSession || !text) return;
  composerSession.setText(`${composerSession.text()}${text}`);
  composerSession.editor.focus();
}

export function draftInComposer(text: string) {
  composerSession?.setText(text);
  composerSession?.editor.focus();
}

export function createManagedComposer(onSubmit: () => void, onQueue?: () => void, lastSentMessage?: () => string | null) {
  const currentDraftScope = () => draftScopeForView(activeView());
  let sending: { scope: string; words: string } | null = null;
  const isSending = (scope: string) => sending?.scope === scope;
  const draftManager = new ComposerDraftManager({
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
      if (untracked(currentDraftScope) !== scope) return;
      const shown = isSending(scope) && content === sending?.words ? "" : content;
      if (untracked(composer.text) === shown) return;
      composer.setText(shown);
    },
  });
  cleanup(() => draftManager.dispose());
  const composer = createComposerEditor(
    onSubmit,
    (next) => {
      const scope = untracked(currentDraftScope);
      if (next === "" && isSending(scope)) return;
      draftManager.edit(scope, next);
    },
    onQueue,
    () => {
      const last = lastSentMessage ? untracked(lastSentMessage) : null;
      if (!last) return;
      composer.setText(last);
      draftManager.edit(untracked(currentDraftScope), last);
    },
  );
  composerSession = composer;
  effect(() => {
    const scope = currentDraftScope();
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    void host;
    void teamId;
    void draftManager.activate(scope);
  });
  effect(() => {
    const seed = coordinatorDraft();
    if (seed === null || currentDraftScope() !== "chief") return;
    void draftManager.activate("chief").then(() => {
      if (untracked(coordinatorDraft) !== seed) return;
      coordinatorDraft.set(null);
      const text = [untracked(composer.text).trim(), seed].filter(Boolean).join("\n\n");
      composer.setText(text);
      draftManager.edit("chief", text);
      focusComposer();
    });
  });
  const sendAndEmpty = async (submit: () => Promise<boolean>): Promise<boolean> => {
    const scope = untracked(currentDraftScope);
    const words = untracked(composer.text);
    const nothingNewTyped = () => untracked(currentDraftScope) === scope && !untracked(composer.text);
    sending = { scope, words };
    composer.setText("");
    const sent = await submit();
    sending = null;
    if (sent && (nothingNewTyped() || untracked(currentDraftScope) !== scope)) void draftManager.clear(scope);
    if (!sent && nothingNewTyped()) {
      composer.setText(words);
      draftManager.edit(scope, words);
    }
    return sent;
  };
  return { composer, draftManager, currentDraftScope, sendAndEmpty };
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
      selectedLabel={selectedModelLabel() || (selectedModelChoice() ? "" : t("composer.selectModel"))}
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

export function ComposerQuoteChip() {
  return (
    <If when={quotedSnippet()}>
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
            onPress={() => quotedSnippet.set(null)}
            class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Icon name="close" size={12} tone="muted" />
          </Button>
        </View>
      )}
    </If>
  );
}

export function SelectionCommentOverlay(props: { area: { left: number; width: number } }) {
  const commentTarget = signal<{ text: string; pageBounds?: Bounds } | null>(null);
  const close = () => {
    commentEditor.setText("");
    commentTarget.set(null);
  };
  const sendSelectionComment = async () => {
    const target = commentTarget();
    const note = commentEditor.text().trim();
    if (!target || !note || sendingMessage()) return;
    const ok = await submitMessage(`> ${target.text.replace(/\n/g, "\n> ")}\n\n${note}`);
    if (ok) {
      close();
      selectionQuote.set(null);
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
    if (sel) {
      commentTarget.set(sel);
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
    if (untracked(note).trim().length === 0) commentTarget.set(null);
  });

  return (
    <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
      {(sel) => (
        <InlineComposer
          testID="selection-comment"
          session={commentEditor}
          at={sel().pageBounds!}
          area={props.area}
          placement="top"
          placeholder={voice.active() ? t("convPane.placeholderListening") : t("composer.quotePlaceholder")}
          busy={sendingMessage()}
          voice={voice}
          onSend={() => void sendSelectionComment()}
          onClose={close}
        />
      )}
    </If>
  );
}
