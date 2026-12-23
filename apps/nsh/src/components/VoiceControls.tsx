import { cleanup, createMotion, effect, keymap, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { clockText, type VoiceFallbackPrompt, type VoiceInput } from "../lib/voice-input";
import { Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";

const PULSE_MS = 1600;

function ListeningDot() {
  const pulse = createMotion({ initial: { opacity: 1 } });
  effect(() => {
    if (reduceMotion()) {
      pulse.reset();
      return;
    }
    void pulse.play({ keyframes: { opacity: [1, 0.35, 1] }, duration: PULSE_MS, easing: "easeInOut", iterations: "infinite" });
    cleanup(() => pulse.stop());
  });
  return <View testID="voice-dot" style={{ opacity: pulse.opacity }} class="h-2 w-2 rounded-full bg-destructive" />;
}

export function VoiceButton(props: { voice: VoiceInput }) {
  return (
    <NativeTooltip text="语音输入" keys={["⇧", "⌘", "D"]}>
      <Button
        testID="composer-mic-btn"
        accessibilityLabel="语音输入"
        onPress={props.voice.start}
        class={`h-8 w-8 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Icon name="microphone" size={18} tone="muted" />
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

export function VoiceControls(props: { voice: VoiceInput }) {
  cleanup(keymap.bind({ escape: props.voice.cancel, enter: props.voice.finish }, { when: "always", overFocused: true }));
  const phase = () => props.voice.phase();
  const statusText = () => {
    if (phase() === "asking") {
      return props.voice.source() === "runner" ? "正在连接执行机" : "准备麦克风";
    }
    if (phase() === "finishing") return "正在整理";
    const host = props.voice.machineName();
    if (props.voice.source() === "runner" && host) {
      return `${host} · ${clockText(props.voice.seconds())}`;
    }
    return clockText(props.voice.seconds());
  };
  return (
    <View testID="voice-controls" class="shrink-0 flex-row items-center gap-1">
      <Button
        testID="voice-cancel"
        accessibilityLabel="取消语音输入"
        onPress={props.voice.cancel}
        class={`h-8 w-8 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Icon name="close" size={16} tone="muted" />
      </Button>
      <View class="mr-2 flex-row items-center gap-1.5">
        <If when={phase() === "listening"}>
          <ListeningDot />
        </If>
        <If when={phase() !== "listening"}>
          <Spinner size={12} />
        </If>
        <Text testID="voice-clock" style={{ fontVariant: ["tabular-nums"] }} class="text-[13px] text-muted-foreground">
          {statusText()}
        </Text>
      </View>
      <Button
        testID="voice-done"
        accessibilityLabel="说完了"
        disabled={phase() === "finishing"}
        onPress={props.voice.finish}
        class="h-[34px] w-[34px] items-center justify-center rounded-full bg-primary active:bg-primary/75"
      >
        <Icon name="check" size={18} tone="primary-fg" />
      </Button>
    </View>
  );
}
