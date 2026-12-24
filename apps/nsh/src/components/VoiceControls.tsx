import { cleanup, computed, createMotion, effect, type JSX, keymap, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { voicePrefs } from "../lib/voice-prefs";
import { BAR_MS, type HeardLevel, type VoiceFallbackPrompt, voiceEngineItems, type VoiceInput } from "../lib/voice-input";
import type { VoiceConversation } from "../lib/voice-conversation";
import { bootstrapData, openNativeMenu, openSettings } from "../store/app-store";
import { ComposerMark, Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { traceText } from "./WorkTrace";

const HOLD_THRESHOLD_MS = 300;
const BAR_MAX_HEIGHT = 20;

export function VoiceButton(props: { testID: string; voice: VoiceInput }) {
  let pressDownAt = 0;
  let holdStarted = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;

  const clearHold = () => {
    if (holdTimer !== undefined) {
      clearTimeout(holdTimer);
      holdTimer = undefined;
    }
  };

  cleanup(clearHold);

  const openEngineMenu = () => {
    openNativeMenu([
      ...voiceEngineItems(bootstrapData()?.machines ?? []),
      null,
      { label: "语音输入设置…", onSelect: () => openSettings("voice") },
    ]);
  };

  const handleMouseDown = () => {
    const mode = untracked(voicePrefs).triggerMode;
    if (mode === "click") return;
    pressDownAt = Date.now();
    holdStarted = false;
    clearHold();
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      if (!untracked(props.voice.active)) {
        holdStarted = true;
        props.voice.start();
      }
    }, HOLD_THRESHOLD_MS);
  };

  const handleMouseUp = () => {
    const mode = untracked(voicePrefs).triggerMode;
    if (mode === "click") return;
    const heldMs = pressDownAt > 0 ? Date.now() - pressDownAt : 0;
    pressDownAt = 0;
    clearHold();
    if (holdStarted || heldMs >= HOLD_THRESHOLD_MS) {
      holdStarted = false;
      if (untracked(props.voice.active)) props.voice.finish();
    }
  };

  const handlePress = () => {
    const mode = untracked(voicePrefs).triggerMode;
    if (mode === "hold") return;
    if (holdStarted) {
      holdStarted = false;
      return;
    }
    props.voice.start();
  };

  return (
    <NativeTooltip
      content={
        <View class="gap-0.5 py-0.5">
          <Text class="text-[12.5px] font-medium leading-[17px] text-popover-foreground">
            点击听写，或按住说话
          </Text>
          <Text class="text-[12px] leading-[16px] text-muted-foreground">
            右键切换识别引擎
          </Text>
        </View>
      }
    >
      <Button
        testID={props.testID}
        accessibilityLabel="语音输入"
        onPressDown={handleMouseDown}
        onPressUp={handleMouseUp}
        onPress={handlePress}
        onContextMenu={openEngineMenu}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <ComposerMark name="dictate" tone="muted" />
      </Button>
    </NativeTooltip>
  );
}

export function VoiceFallbackNotice(props: {
  fallback: VoiceFallbackPrompt;
  onUseSystem: () => void;
  onCancel: () => void;
}) {
  return (
    <View
      testID="voice-fallback-notice"
      style={CARD_ROW.shape}
      class={`w-full max-w-[680px] flex-row items-center gap-2.5 px-3 py-2 ${CARD_ROW.fill} ${CARD_ROW.rim}`}
    >
      <View class="h-[19px] shrink-0 justify-center self-start">
        <Icon name="info" size={16} tone="waiting" />
      </View>
      <View class="min-w-0 flex-1">
        <Text class={CARD_ROW.title}>{props.fallback.title}</Text>
        <Text class={CARD_ROW.detail}>{props.fallback.detail}</Text>
      </View>
      <View class="shrink-0 flex-row items-center gap-1.5">
        <If when={props.fallback.canUseSystemSpeech}>
          <MacButton testID="voice-use-system" label="使用系统语音识别" onPress={props.onUseSystem} />
        </If>
        <MacButton testID="voice-fallback-cancel" label="取消" onPress={props.onCancel} />
      </View>
    </View>
  );
}

const BAR_PITCH = 4;
const BAR_WIDTH = 2;
const LONGEST_MS = 60 * 60 * 1000;

const barHeight = (level: number) => BAR_WIDTH + Math.round(level * (BAR_MAX_HEIGHT - BAR_WIDTH) * 2) / 2;

function Waveform(props: { heard: readonly HeardLevel[]; moving: boolean }) {
  const roll = createMotion();
  const width = signal(0);
  const rolling = computed(() => props.moving && props.heard.length > 0);
  const steps = () => (reduceMotion() ? (props.heard[props.heard.length - 1]?.at ?? 0) * BAR_PITCH : 0);
  effect(() => {
    if (!rolling() || reduceMotion()) return;
    void roll.play({
      keyframes: { translateX: [0, (-LONGEST_MS / BAR_MS) * BAR_PITCH] },
      duration: LONGEST_MS,
      easing: "linear",
      iterations: "infinite",
    });
    cleanup(() => roll.stop());
  });
  return (
    <View
      testID="voice-waveform"
      accessibilityElementsHidden
      class={`h-6 min-w-0 flex-1 overflow-hidden transition-opacity duration-200 ${props.moving ? "" : "opacity-40"}`}
      style={{ maskImage: "linear-gradient(to right, transparent, black 24px)" }}
      onLayout={(e) => width.set(e.bounds.size.width)}
    >
      <View class="absolute top-0 bottom-0" style={{ left: width() - steps(), width: 0, transform: roll.transform }}>
        <Each of={props.heard} key={(bar) => bar.at}>
          {(bar) => (
            <View
              class="absolute rounded-full bg-foreground"
              style={{
                left: bar().at * BAR_PITCH,
                top: (24 - barHeight(bar().level)) / 2,
                width: BAR_WIDTH,
                height: barHeight(bar().level),
              }}
            />
          )}
        </Each>
      </View>
    </View>
  );
}

function VoiceRow(props: { testID: string; open: boolean; onClosed: () => void; children?: JSX.Element }) {
  const fade = createMotion({ initial: { opacity: 0 } });
  effect(() => {
    const open = props.open;
    void fade
      .play({ keyframes: { opacity: [open ? 1 : 0] }, duration: open ? 200 : 140, easing: "easeOut" })
      .then(({ finished }) => {
        if (finished && !open) props.onClosed();
      });
  });
  return (
    <View
      testID={props.open ? props.testID : `${props.testID}-leaving`}
      style={{ opacity: fade.opacity, pointerEvents: props.open ? "auto" : "none" }}
      class="absolute inset-0 flex-row items-center gap-2"
    >
      {props.children}
    </View>
  );
}

function LeaveVoice(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <NativeTooltip text={props.label} keys={["Esc"]}>
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        onPress={props.onPress}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.12]`}
      >
        <Icon name="close" size={18} />
      </Button>
    </NativeTooltip>
  );
}

function FilledAction(props: { testID: string; label: string; disabled?: boolean; onPress: () => void; children?: JSX.Element }) {
  return (
    <NativeTooltip text={props.label}>
      <Button
        testID={props.testID}
        accessibilityLabel={props.label}
        disabled={props.disabled}
        onPress={props.onPress}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full bg-primary active:bg-primary/75 ${props.disabled ? "opacity-40" : ""}`}
      >
        {props.children}
      </Button>
    </NativeTooltip>
  );
}

export function TalkButton(props: { testID: string; onPress: () => void }) {
  return (
    <FilledAction testID={props.testID} label={traceText().voiceStart} onPress={props.onPress}>
      <ComposerMark name="talk" tone="primary-fg" />
    </FilledAction>
  );
}

export function TalkControls(props: { talk: VoiceConversation; voice: VoiceInput; heardWords: boolean; onClosed: () => void }) {
  const phase = () => props.talk.phase();
  effect(() => {
    if (!props.talk.active()) return;
    cleanup(
      keymap.bind({ escape: props.talk.end, enter: props.talk.saidIt }, { when: "always", overFocused: true }),
    );
  });
  const line = () => (phase() === "thinking" ? traceText().thinking : props.talk.caption());
  return (
    <VoiceRow testID="talk-controls" open={props.talk.active()} onClosed={props.onClosed}>
      <LeaveVoice testID="talk-end" label={traceText().voiceEnd} onPress={props.talk.end} />
      <If
        when={phase() === "listening"}
        else={
          <Text testID="talk-line" class="min-w-0 flex-1 text-[14px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {line()}
          </Text>
        }
      >
        <Waveform heard={props.voice.heard()} moving={props.voice.phase() === "listening"} />
      </If>
      <If
        when={phase() === "listening"}
        else={
          <FilledAction testID="talk-break-in" label={traceText().voiceBreakIn} onPress={props.talk.breakIn}>
            <View class="h-2.5 w-2.5 rounded-[2px] bg-primary-foreground" />
          </FilledAction>
        }
      >
        <FilledAction
          testID="talk-say"
          label={traceText().voiceSay}
          disabled={!props.heardWords || props.voice.phase() === "finishing"}
          onPress={props.talk.saidIt}
        >
          <ComposerMark name="send" tone="primary-fg" />
        </FilledAction>
      </If>
    </VoiceRow>
  );
}

export function VoiceControls(props: { voice: VoiceInput; onSend: () => void; onClosed: () => void }) {
  effect(() => {
    if (!props.voice.active()) return;
    cleanup(
      keymap.bind({ escape: props.voice.cancel, enter: props.voice.finish }, { when: "always", overFocused: true }),
    );
  });
  const listening = () => props.voice.phase() === "listening";
  const finishing = () => props.voice.phase() === "finishing";

  return (
    <VoiceRow testID="voice-controls" open={props.voice.active()} onClosed={props.onClosed}>
      <LeaveVoice testID="voice-cancel" label="取消听写" onPress={props.voice.cancel} />
      <Waveform heard={props.voice.heard()} moving={listening()} />
      <NativeTooltip text="停止并保留文字" keys={["↩"]}>
        <Button
          testID="voice-done"
          accessibilityLabel={finishing() ? "正在整理" : "停止并保留文字"}
          disabled={finishing()}
          onPress={props.voice.finish}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
        >
          <If when={finishing()}>
            <Spinner size={14} />
          </If>
          <If when={!finishing()}>
            <View style={{ width: 12, height: 12, borderRadius: 3 }} class="bg-foreground" />
          </If>
        </Button>
      </NativeTooltip>
      <FilledAction testID="voice-send" label="停止并发送" disabled={finishing()} onPress={props.onSend}>
        <ComposerMark name="send" tone="primary-fg" />
      </FilledAction>
    </VoiceRow>
  );
}

export function UnderVoice(props: { covered: boolean; children?: JSX.Element }) {
  const fade = createMotion();
  const covered = signal(false);
  effect(() => {
    const listening = props.covered;
    untracked(() => {
      if (!listening) covered.set(false);
      void fade
        .play({ keyframes: { opacity: [listening ? 0 : 1] }, duration: listening ? 120 : 200, easing: "easeOut" })
        .then(({ finished }) => {
          if (finished && listening) covered.set(true);
        });
    });
  });
  return (
    <View
      style={{ opacity: fade.opacity, pointerEvents: props.covered ? "none" : "box-none" }}
      class="h-7 flex-row items-center gap-0.5"
    >
      <If when={!covered()}>{props.children}</If>
    </View>
  );
}
