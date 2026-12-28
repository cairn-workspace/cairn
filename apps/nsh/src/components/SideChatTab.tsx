import { cleanup, computed, effect, type ScrollRef, signal, Text, untracked, View } from "nsh";
import { openMacPermissionPane } from "../api/auth-and-machines";
import { t } from "../i18n";
import { parseSideChatCommand } from "../lib/btw-command";
import { draftScopeForView } from "../lib/composer-drafts";
import { drawnPagesOf } from "../lib/message-attachments";
import { createVoiceInput } from "../lib/voice-input";
import {
  activeView,
  askBtwForScope,
  bootstrapData,
  btwCardFor,
  hostConfig,
  showToast,
} from "../store/app-store";
import { createComposerEditor } from "../ui/composer-editor";
import { LoadingLine } from "../ui/loading";
import { EmptyState } from "../ui/search-field";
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

  const composer = createComposerEditor(
    () => {
      if (untracked(voice.active)) voice.finish();
      else void sendDraft();
    },
    undefined,
    undefined,
    () => {
      const last = untracked(turns).findLast((turn) => turn.question.trim().length > 0)?.question;
      if (last) composer.setText(last);
    },
  );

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

  const turnPages = computed(() => drawnPagesOf(turns().flatMap((turn) => (turn.answer ? [turn.answer] : []))));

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
              <If when={turn().loading && !turn().answer}>
                <LoadingLine testID="side-chat-loading" label={t("btw.thinking")} />
              </If>
              <If when={turn().answer}>
                {(answer) => (
                  <AssistantReply
                    text={answer()}
                    msgId={`side-chat-${turn().id}`}
                    at={turn().createdAt}
                    drawnPages={turnPages()}
                  />
                )}
              </If>
              <If when={!turn().loading && Boolean(turn().contextTruncated) && Boolean(turn().answer)}>
                <Text testID="side-chat-truncated-note" class="text-[11px] leading-[15px] text-muted-foreground">
                  {t("btw.truncatedFallback")}
                </Text>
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
