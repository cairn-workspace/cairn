import { cleanup, effect, type ScrollRef, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { t } from "../i18n";
import { parseSideChatCommand } from "../lib/btw-command";
import { draftScopeForView } from "../lib/composer-drafts";
import { createVoiceInput } from "../lib/voice-input";
import {
  activeView,
  askBtwForScope,
  bootstrapData,
  btwCardFor,
  clearSideChat,
  hostConfig,
  showToast,
} from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { CopyButton } from "../ui/copy-button";
import { Icon } from "../ui/icons";
import { LoadingLine } from "../ui/loading";
import { EmptyState } from "../ui/search-field";
import { FILL } from "../ui/surface-tokens";
import { TopBarScroll } from "../ui/top-bar";
import { AssistantReply } from "./ConversationMessageParts";
import { UserBubble } from "./MessageAttachments";
import { SharedComposerShell } from "./SharedComposerShell";
import { VoiceFallbackNotice } from "./VoiceControls";

export function SideChatTab(props: { scope?: string }) {
  const scope = () => props.scope ?? draftScopeForView(activeView());
  const entry = () => btwCardFor(scope());
  const turns = () => entry()?.turns ?? [];
  const loading = () => Boolean(entry()?.loading);
  const composerHeight = signal(72);
  let scrollRef: ScrollRef | undefined;

  const sendDraft = async () => {
    const raw = untracked(composer.text).trim();
    if (!raw || untracked(loading)) return;
    const parsed = parseSideChatCommand(raw);
    const question = parsed.isSideChat ? parsed.question : raw;
    if (!question) return;
    composer.setText("");
    const ok = await askBtwForScope(untracked(scope), question);
    if (!ok && !untracked(composer.text)) {
      composer.setText(raw);
    }
  };

  const composer = createComposerEditor(() => {
    if (untracked(voice.active)) voice.finish();
    else void sendDraft();
  });

  const voice = createVoiceInput({
    editor: composer.editor,
    host: () => hostConfig(),
    teamId: () => bootstrapData()?.teamId,
    machines: () => bootstrapData()?.machines ?? [],
    onProblem: (problem) =>
      showToast(problem.message, {
        tone: "warn",
        action: problem.settings
          ? {
              label: t("convPane.openSettings"),
              testID: "side-chat-voice-open-settings",
              onPress: () => void openMacPermissionPane("privacy"),
            }
          : undefined,
      }),
  });
  cleanup(voice.leave);

  effect(() => {
    const list = turns();
    const latest = list[list.length - 1];
    void latest?.answer;
    void latest?.error;
    void latest?.loading;
    if (list.length === 0) return;
    setTimeout(() => {
      scrollRef?.scrollToEnd({ animated: true });
    }, 50);
  });

  const modeCaption = () => {
    const mode = entry()?.mode;
    if (mode === "native") return `${t("btw.readOnlyBadge")} · ${t("btw.modeNative")}`;
    if (mode === "isolated_read_only") return `${t("btw.readOnlyBadge")} · ${t("btw.modeIsolated")}`;
    return t("btw.readOnlyBadge");
  };

  const transcriptCopyText = () =>
    turns()
      .map((turn) => [turn.question, turn.answer].filter(Boolean).join("\n\n"))
      .filter(Boolean)
      .join("\n\n---\n\n");

  const canSend = () => composer.text().trim().length > 0;

  return (
    <View testID="side-chat-tab" class="flex-1">
      <TopBarScroll
        testID="side-chat-scroll"
        surface="panel"
        foot={composerHeight()}
        ref={(ref) => {
          scrollRef = ref;
        }}
        contentClass="grow px-4 pb-4 gap-4"
        contentStyle={{ paddingTop: 8 }}
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text
            testID="side-chat-mode-badge"
            class="min-w-0 flex-1 text-[11.5px] text-muted-foreground/80"
            style={{ numberOfLines: 1 }}
          >
            {modeCaption()}
          </Text>
          <If when={turns().length > 0}>
            <View class="flex-row items-center gap-0.5 shrink-0">
              <If when={transcriptCopyText().length > 0}>
                <CopyButton
                  testID="side-chat-copy-btn"
                  text={transcriptCopyText}
                  label={t("btw.copyAnswer")}
                  copiedLabel={t("btw.copiedAnswer")}
                />
              </If>
              <Button
                testID="side-chat-clear-btn"
                accessibilityLabel={t("btw.clearLabel")}
                onPress={() => clearSideChat(scope())}
                class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <Icon name="eraser" size={12} tone="muted" />
              </Button>
            </View>
          </If>
        </View>

        <If when={turns().length === 0}>
          <View testID="side-chat-empty" class="flex-1 justify-center">
            <EmptyState title={t("btw.title")} detail={t("btw.emptyState")} />
          </View>
        </If>

        <Each of={turns()} key={(turn) => String(turn.id)}>
          {(turn) => (
            <View testID={`side-chat-turn-${turn().id}`} class="w-full gap-3">
              <View class="items-end">
                <UserBubble text={turn().question} at={turn().createdAt} />
              </View>
              <If when={turn().loading}>
                <LoadingLine testID="side-chat-loading" label={t("btw.thinking")} />
              </If>
              <If when={turn().answer}>
                {(answer) => (
                  <AssistantReply
                    text={answer()}
                    msgId={`side-chat-${turn().id}`}
                    at={turn().createdAt}
                  />
                )}
              </If>
              <If when={turn().error}>
                {(err) => (
                  <Text testID="side-chat-error" class="text-[13px] leading-[19px] text-status-error">
                    {err()}
                  </Text>
                )}
              </If>
            </View>
          )}
        </Each>

        <View style={{ height: Math.max(0, composerHeight() - 8) }} />
      </TopBarScroll>

      <View
        onLayout={(e) => composerHeight.set(e.bounds.size.height)}
        style={{ position: "absolute", bottom: 0, left: 0, right: 0, pointerEvents: "box-none" }}
        class="px-3 pb-3 pt-1"
      >
        <If when={voice.fallback()}>
          {(fb) => (
            <View class="pb-2">
              <VoiceFallbackNotice
                fallback={fb()}
                onUseSystem={voice.useSystemSpeech}
                onCancel={voice.dismissFallback}
              />
            </View>
          )}
        </If>
        <SharedComposerShell
          testID="side-chat-composer-bar"
          inputTestID="side-chat-composer-input"
          sendTestID="side-chat-send-btn"
          micTestID="side-chat-mic-btn"
          session={composer}
          placeholder={voice.active() ? t("convPane.placeholderListening") : t("btw.placeholder")}
          voice={voice}
          canSend={canSend()}
          busy={loading()}
          onSend={() => void sendDraft()}
        />
      </View>
    </View>
  );
}
