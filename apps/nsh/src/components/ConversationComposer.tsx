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
import { Button, Input } from "nsh/base";
import { fetchComposerDraft, saveComposerDraft } from "../api/cairn-client";
import { anchorWithin } from "../lib/anchor-within";
import { ComposerDraftManager, draftScopeForView } from "../lib/composer-drafts";
import {
  activeView,
  appZoom,
  bootstrapData,
  chooseConversationModel,
  chooseThinkingLevel,
  coordinatorDraft,
  currentModelMeta,
  hostConfig,
  openSettings,
  pickableModelGroups,
  quotedSnippet,
  selectedModelChoice,
  selectedModelLabel,
  selectedThinkingLevel,
  selectionQuote,
  sendingMessage,
  submitMessage,
} from "../store/app-store";
import { type ComposerEditorSession, createComposerEditor } from "../ui/composer-editor";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon, SendArrow } from "../ui/icons";
import { NativeTooltip } from "../ui/native-tooltip";
import { NativePressButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { mentionIcon } from "./ComposerSuggestions";
import { ModelPickerControl } from "./ModelPickerControl";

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
    mentionIcon,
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

export function ModelPickerPopover() {
  const needsModelSetup = () => pickableModelGroups().length === 0 && !selectedModelChoice();
  const activeEffort = () => selectedThinkingLevel() ?? currentModelMeta()?.thinkingDefault ?? null;
  effect(() => {
    if (modelPickerOpen() && needsModelSetup()) {
      queueMicrotask(() => {
        modelPickerOpen.set(false);
        openSettings("models", { addProvider: true });
      });
    }
  });
  return (
    <>
      <If when={needsModelSetup()}>
        <NativeTooltip text="接入模型服务商" testID="tooltip-model-picker">
          <NativePressButton
            testID="model-picker-trigger"
            accessibilityLabel="待接入模型"
            onPress={() => openSettings("models", { addProvider: true })}
            class="h-[30px] shrink-0 rounded-full px-2.5 flex-row items-center gap-1.5"
          >
            <Icon name="plus" size={12} tone="muted" />
            <Text class="shrink-0 text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              待接入模型
            </Text>
          </NativePressButton>
        </NativeTooltip>
      </If>
      <If when={!needsModelSetup()}>
        <ModelPickerControl
          open={modelPickerOpen()}
          onOpenChange={(open) => modelPickerOpen.set(open)}
          selectedProvider={selectedModelChoice()?.provider}
          selectedModelId={selectedModelChoice()?.modelId}
          selectedLabel={selectedModelLabel() || (selectedModelChoice() ? "" : "选择模型")}
          unset={!selectedModelChoice()}
          selectedEffort={activeEffort()}
          thinkingLevels={currentModelMeta()?.thinkingLevels}
          placement="top"
          align="end"
          zoom={appZoom()}
          offset={14}
          popoverTestID="model-picker-browser"
          triggerTestID="model-picker-trigger"
          onChooseModel={(m) => {
            void chooseConversationModel(m.provider, m.modelId, m.label, m.thinkingDefault ?? null);
          }}
          onChooseEffort={(lv) => {
            void chooseThinkingLevel(lv);
          }}
        />
      </If>
    </>
  );
}

export function SendButton(props: { testID: string; enabled: boolean; busy: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel="发送消息"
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
            accessibilityLabel="取消引用"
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
  const selComment = signal("");
  const commentTarget = signal<{ text: string; pageBounds?: Bounds } | null>(null);
  effect(() => {
    const sel = selectionQuote();
    if (sel) {
      commentTarget.set(sel);
      cleanup(
        keymap.bind(
          "mod+c",
          () => {
            if (untracked(selComment).length === 0) void Clipboard.writeText(sel.text);
          },
          { when: "always", passThrough: true },
        ),
      );
      return;
    }
    if (untracked(selComment).trim().length === 0) commentTarget.set(null);
  });

  const placed = (bounds: Bounds) => anchorWithin(bounds, 400, props.area);

  const sendSelectionComment = async () => {
    const target = commentTarget();
    const note = selComment().trim();
    if (!target || !note || sendingMessage()) return;
    const ok = await submitMessage(`> ${target.text.replace(/\n/g, "\n> ")}\n\n${note}`);
    if (ok) {
      selComment.set("");
      commentTarget.set(null);
      selectionQuote.set(null);
    }
  };

  return (
    <If when={commentTarget()?.pageBounds ? commentTarget() : null}>
      {(sel) => (
        <Overlay
          anchor={placed(sel().pageBounds!).anchor}
          placement="top"
          offset={6}
          onCancel={() => {
            selComment.set("");
            commentTarget.set(null);
          }}
        >
          <FloatingSurface
            preset="composer"
            testID="selection-comment"
            width={placed(sel().pageBounds!).width}
            style={{ borderRadius: 999 }}
            class="h-[46px] flex-row items-center gap-1 pl-4 pr-2"
          >
            <Input
              testID="selection-comment-input"
              autoFocus
              value={selComment()}
              onChange={(e) => selComment.set(e.value)}
              placeholder="针对这段话提问"
              submitBehavior="submit"
              onSubmit={() => void sendSelectionComment()}
              class="min-w-0 flex-1 text-[15px] text-foreground"
            />
            <SendButton
              testID="selection-comment-send"
              enabled={selComment().trim().length > 0}
              busy={sendingMessage()}
              onPress={() => void sendSelectionComment()}
            />
          </FloatingSurface>
        </Overlay>
      )}
    </If>
  );
}
