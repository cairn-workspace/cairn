import {
  type Bounds,
  cleanup,
  Clipboard,
  effect,
  keymap,
  Overlay,
  signal,
  Storage,
  Text,
  untracked,
  View,
} from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import { anchorWithin } from "../lib/anchor-within";
import { ComposerDraftManager, draftScopeForView } from "../lib/composer-drafts";
import { estimatedTextWidth } from "../lib/composer-layout";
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
  submitMessage,
} from "../store/app-store";
import { ComposerEditor, type ComposerEditorSession, createComposerEditor } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon, SendArrow } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";
import { ModelPickerControl, type PickerNotice } from "./ModelPickerControl";

export const modelPickerOpen = signal(false);

let composerSession: ComposerEditorSession | undefined;

export function focusComposer() {
  composerSession?.editor.focus();
}

export function draftInComposer(text: string) {
  composerSession?.setText(text);
  composerSession?.editor.focus();
}

export function createManagedComposer(onSubmit: () => void, onQueue?: () => void) {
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

export function ModelPickerPopover(props: { notice: () => PickerNotice | null }) {
  return (
    <ModelPickerControl
      notice={props.notice()}
      open={modelPickerOpen()}
      onOpenChange={(open) => modelPickerOpen.set(open)}
      selectedProvider={selectedModelChoice()?.provider}
      selectedModelId={selectedModelChoice()?.modelId}
      selectedLabel={selectedModelLabel() || (selectedModelChoice() ? "" : t("composer.selectModel"))}
      unset={!selectedModelChoice()}
      selectedEffort={selectedThinkingLevel() ?? null}
      thinkingLevels={currentModelMeta()?.thinkingLevels}
      thinkingDefault={currentModelMeta()?.thinkingDefault}
      placement="top"
      align="end"
      zoom={appZoom()}
      offset={14}
      popoverTestID="model-picker-browser"
      triggerTestID="model-picker-trigger"
      onSetupModel={() => openSettings("models", { addProvider: true })}
      onChooseModel={(m) => {
        void chooseConversationModel(m.provider, m.modelId, m.label, m.thinkingDefault ?? null);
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

export function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={t("composer.sendLabel")}
      disabled={props.busy}
      onPress={props.onPress}
      class={`h-7 w-7 rounded-full items-center justify-center shrink-0 ${
        props.enabled ? "bg-primary active:bg-primary/75" : "bg-foreground/[0.11]"
      }`}
    >
      <View class={props.enabled ? "" : "opacity-60"}>
        <SendArrow tone={props.enabled ? "primary-fg" : "muted"} />
      </View>
    </Button>
  );
}

export function ComposerQuoteChip() {
  return (
    <If when={quotedSnippet()}>
      {(q) => (
        <View
          testID="composer-quote"
          style={{ borderCurve: "continuous" }}
          class="self-start max-w-full flex-row items-center gap-1.5 rounded-[12px] bg-foreground/[0.06] py-1 pl-2.5 pr-1"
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
    () => void sendSelectionComment(),
    () => {},
  );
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
  effect(() => {
    if (!commentTarget()?.pageBounds) return;
    cleanup(keymap.bind({ escape: close }, { when: "always" }));
    queueMicrotask(() => commentEditor.editor.focus());
  });

  const placed = (bounds: Bounds) => anchorWithin(bounds, 400, props.area);
  const isSingle = (bounds: Bounds) => {
    const shown = note().length > 0 ? note() : t("composer.quotePlaceholder");
    return !note().includes("\n") && estimatedTextWidth(shown) <= placed(bounds).width - 64;
  };

  return (
    <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
      {(sel) => (
        <Overlay
          anchor={placed(sel().pageBounds!).anchor}
          placement="top"
          offset={6}
          onCancel={close}
        >
          <FloatingSurface
            preset="composer"
            testID="selection-comment"
            width={placed(sel().pageBounds!).width}
            style={isSingle(sel().pageBounds!) ? { borderRadius: 999 } : undefined}
            class={
              isSingle(sel().pageBounds!)
                ? "h-[46px] flex-row items-center gap-1 pl-3.5 pr-2"
                : "pl-2 pr-1.5 pt-1.5 pb-1.5 gap-1"
            }
          >
            <ComposerEditor
              testID="selection-comment-input"
              session={commentEditor}
              autoFocus
              placeholder={t("composer.quotePlaceholder")}
              onPasteFiles={() => {}}
              class={isSingle(sel().pageBounds!) ? "min-w-0 flex-1" : "mx-1 mt-0.5"}
            />
            <View class={isSingle(sel().pageBounds!) ? "shrink-0" : "flex-row justify-end"}>
              <SendButton
                testID="selection-comment-send"
                enabled={note().trim().length > 0}
                busy={sendingMessage()}
                onPress={() => void sendSelectionComment()}
              />
            </View>
          </FloatingSurface>
        </Overlay>
      )}
    </If>
  );
}
