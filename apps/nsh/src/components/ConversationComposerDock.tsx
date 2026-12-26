import { Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { dockFoot, isPhone } from "../lib/phone";
import { secretTitle, type waitingSecret } from "../lib/secret-card";
import { startSuggestions } from "../lib/start-suggestions";
import type { resolveTaskAccountState } from "../lib/task-account";
import type { VoiceConversation } from "../lib/voice-conversation";
import type { VoiceInput } from "../lib/voice-input";
import { activeTodos, activeView, appZoom, conversationContext, currentProject, helperView, pendingAttachments, sendingMessage, sidebarLaidWidth, sidebarOpen, stopActiveRun, uploadPastedFiles } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { ContextRing } from "../ui/primitives";
import { Reveal } from "../ui/reveal";
import { openTask } from "../ui/task-menu";
import { ComposerSuggestionPanel, type createComposerSuggestions } from "./ComposerSuggestions";
import { ComposerQuoteChip, type createManagedComposer, ModelPickerPopover, SelectionCommentOverlay } from "./ConversationComposer";
import { LatestButton } from "./ConversationFind";
import { ComposerPlusMenu } from "./ConversationMenus";
import { PendingAttachments } from "./MessageAttachments";
import { PhoneVoicePanel } from "./PhoneVoicePanel";
import { QuestionActions, QuestionPanel, type QuestionSession } from "./QuestionPanel";
import { SharedComposerShell } from "./SharedComposerShell";
import { StartPage } from "./StartPage";
import { limitSignIn } from "./TaskLimitNotice";
import { VoiceFallbackNotice } from "./VoiceControls";

interface ConversationComposerDockProps {
  paneWidth: () => number;
  paneHeight: () => number;
  composerHeight: () => number;
  composerWidth: () => number;
  onComposerWidthChange: (width: number) => void;
  narrow: () => boolean;
  starting: () => boolean;
  dockLift: () => number;
  boxWidth: () => string;
  farFromLatest: () => boolean;
  secretAbove: () => boolean;
  secretWanted: () => ReturnType<typeof waitingSecret>;
  onJumpToLatest: () => void;
  onShowSecret: () => void;
  onFollowDock: (height: number) => void;
  onPickStartPrompt: (prompt: string) => void;
  suggestions: ReturnType<typeof createComposerSuggestions>;
  composer: ReturnType<typeof createManagedComposer>["composer"];
  composerPlaceholder: () => string;
  voice: VoiceInput;
  talk: VoiceConversation;
  canTalk: () => boolean;
  canSend: () => boolean;
  isRunningNow: () => boolean;
  composerSingleRow: () => boolean;
  question: () => QuestionSession | null;
  cardShown: () => QuestionSession | null;
  onClearCardShown: () => void;
  draft: () => string;
  leaveVoice: () => { id: string; label: string; onPress: () => void } | null;
  taskAccount: () => ReturnType<typeof resolveTaskAccountState>;
  onSendDraft: () => void;
  onAnswerWithDraft: (session: QuestionSession) => void;
}

export function ConversationComposerDock(props: ConversationComposerDockProps) {
  let composerBarRef: ViewRef | undefined;
  return (
    <If when={!helperView()}>
      <SelectionCommentOverlay area={{ left: sidebarOpen() ? sidebarLaidWidth() : 0, width: props.paneWidth() }} />
  
      <If when={props.starting()}>
        <StartPage
          projectName={activeView().kind === "project" ? (currentProject()?.name ?? t("convPane.thisProjectFallback")) : null}
          lift={props.dockLift()}
          dockHeight={props.composerHeight()}
          suggestions={startSuggestions({
            todos: activeTodos(),
            projectId: activeView().kind === "project" ? (currentProject()?.id ?? null) : null,
            hasRepo: Boolean(currentProject()?.repoKind || currentProject()?.githubRepo || currentProject()?.localPath),
          })}
          onPick={(suggestion) => {
            if ("open" in suggestion) return openTask(suggestion.open);
            props.onPickStartPrompt(suggestion.prompt);
          }}
        />
      </If>
      <ComposerSuggestionPanel suggestions={props.suggestions} width={props.boxWidth()} bottom={props.dockLift() + props.composerHeight() + 2} room={props.paneHeight()} />
      <LatestButton
        shown={props.farFromLatest()}
        bottom={props.composerHeight() + 8}
        onPress={props.onJumpToLatest}
      >
        <If when={props.secretAbove() ? props.secretWanted() : null}>
          {(card) => (
            <FloatingSurface preset="capsule">
              <Button
                testID="secret-jump"
                onPress={props.onShowSecret}
                class="h-[34px] flex-row items-center gap-2 rounded-full pl-3 pr-3.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
              >
                <Icon name="key" size={16} tone="fg" />
                <Text class="text-[13px] text-foreground">{t("convPane.missingSecret", { title: secretTitle(card()) })}</Text>
                <Icon name="arrow-up" size={12} tone="muted" />
              </Button>
            </FloatingSurface>
          )}
        </If>
      </LatestButton>
      <View
        onLayout={(e) => props.onFollowDock(e.bounds.size.height)}
        style={{ position: "absolute", bottom: props.dockLift(), left: 0, right: 0, paddingBottom: dockFoot(), pointerEvents: "box-none" }}
        class={`pt-1.5 gap-2 ${props.narrow() ? "px-2.5" : "px-4"}`}
      >
        <View
          class={`w-full self-center ${props.boxWidth()}`}
          onLayout={(e) => props.onComposerWidthChange(e.bounds.size.width)}
        >
          <If when={props.voice.fallback()}>
            {(fb) => (
              <View class="pb-2">
                <VoiceFallbackNotice
                  fallback={fb()}
                  onUseSystem={props.voice.useSystemSpeech}
                  onCancel={props.voice.dismissFallback}
                />
              </View>
            )}
          </If>
          <If when={props.cardShown()}>
            {(session) => (
              <Reveal open={props.question() !== null} onClosed={props.onClearCardShown}>
                <View class="pb-2">
                  <QuestionPanel session={session()} typing={props.draft().trim().length > 0} live={props.question() !== null} />
                </View>
              </Reveal>
            )}
          </If>
          <If
            when={isPhone && props.voice.active() && !props.talk.active()}
            else={
          <View
            class="w-full"
            style={isPhone && props.suggestions.activeKey() === "command" ? { borderRadius: 22, borderCurve: "continuous", borderWidth: 1, borderColor: "rgba(214, 104, 72, 0.5)" } : undefined}
          >
          <SharedComposerShell
            testID="props.composer-bar"
            inputTestID="props.composer-input"
            sendTestID="props.composer-send-btn"
            stopTestID="props.composer-stop-btn"
            micTestID="props.composer-mic-btn"
            talkTestID="props.composer-props.talk-btn"
            surfaceRef={(r) => {
              composerBarRef = r;
            }}
            session={props.composer}
            placeholder={props.composerPlaceholder()}
            onPasteFiles={(paste) => void uploadPastedFiles(paste)}
            voice={props.voice}
            talk={props.talk}
            canTalk={props.canTalk()}
            canSend={props.canSend()}
            busy={sendingMessage()}
            running={props.isRunningNow()}
            singleRow={props.composerSingleRow()}
            hideSend={props.question() !== null}
            stopLabel={t("convPane.stopRun")}
            onSend={props.onSendDraft}
            onStop={() => void stopActiveRun()}
            header={
              <>
                <ComposerQuoteChip />
                <If when={pendingAttachments().length > 0}>
                  <PendingAttachments files={pendingAttachments()} />
                </If>
              </>
            }
            leading={
              <ComposerPlusMenu
                quiet={props.question() !== null}
                popupWidth={props.composerWidth()}
                composer={() => composerBarRef}
                leave={props.leaveVoice()}
              />
            }
            controls={
              <If when={!props.question()}>
                <ModelPickerPopover notice={() => (activeView().kind === "worker" ? limitSignIn(props.taskAccount()) : null)} />
                <If when={conversationContext()}>
                  {(context) => <ContextRing context={context()} zoom={appZoom()} />}
                </If>
              </If>
            }
            trailing={
              <If when={props.question()}>
                {(session) => <QuestionActions session={session()} onAnswer={() => props.onAnswerWithDraft(session())} />}
              </If>
            }
          />
          </View>
            }
          >
            <PhoneVoicePanel voice={props.voice} onSend={() => props.voice.finishAndSend(props.onSendDraft)} />
          </If>
        </View>
      </View>
    </If>
  );
}
