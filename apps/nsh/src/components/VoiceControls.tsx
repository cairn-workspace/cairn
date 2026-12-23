import { cleanup, keymap, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import {
  updateVoicePrefs,
  VOICE_ENGINE_LABELS,
  VOICE_ENGINE_ORDER,
  voicePrefs,
} from "../lib/voice-prefs";
import type { VoiceFallbackPrompt, VoiceInput } from "../lib/voice-input";
import { openNativeMenu, openSettings } from "../store/app-store";
import { Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";

const HOLD_THRESHOLD_MS = 300;
const BAR_MIN_HEIGHT = 2.5;
const BAR_MAX_HEIGHT = 20;

export function VoiceButton(props: { voice: VoiceInput }) {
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
      ...VOICE_ENGINE_ORDER.map((id) => ({
        label: VOICE_ENGINE_LABELS[id],
        checked: voicePrefs().engine === id,
        onSelect: () => updateVoicePrefs({ engine: id }),
      })),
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
        testID="composer-mic-btn"
        accessibilityLabel="语音输入"
        onPressDown={handleMouseDown}
        onPressUp={handleMouseUp}
        onPress={handlePress}
        onContextMenu={openEngineMenu}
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

function WaveformBar(props: { level: () => number }) {
  const speaking = () => props.level() > 0.04;
  const barHeight = () => {
    const lv = props.level();
    if (lv <= 0.04) return BAR_MIN_HEIGHT;
    return Math.round((4 + lv * (BAR_MAX_HEIGHT - 4)) * 10) / 10;
  };
  return (
    <View
      style={{ width: 2, height: barHeight(), borderRadius: 1 }}
      class={speaking() ? "bg-foreground/85" : "bg-foreground/30"}
    />
  );
}

export function VoiceControls(props: { voice: VoiceInput; onSend?: () => void }) {
  cleanup(
    keymap.bind(
      { escape: props.voice.cancel, enter: props.voice.finish },
      { when: "always", overFocused: true },
    ),
  );
  const phase = () => props.voice.phase();
  const isFinishing = () => phase() === "finishing";
  const isAsking = () => phase() === "asking";

  return (
    <View testID="voice-controls" class="min-w-0 flex-1 flex-row items-center gap-2">
      <Button
        testID="voice-cancel"
        accessibilityLabel="取消语音输入"
        onPress={props.voice.cancel}
        class={`h-8 w-8 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.12]`}
      >
        <Icon name="close" size={16} />
      </Button>

      <View class="min-w-0 flex-1 h-7 flex-row items-center justify-center gap-2 overflow-hidden">
        <If when={isAsking() || isFinishing()}>
          <Spinner size={12} />
          <Text testID="voice-status-text" class="text-[13px] text-muted-foreground">
            {isFinishing()
              ? "正在整理"
              : props.voice.source() === "runner"
                ? "正在连接执行机"
                : "准备麦克风"}
          </Text>
        </If>
        <If when={!isAsking() && !isFinishing()}>
          <View
            testID="voice-waveform"
            class="flex-1 h-6 flex-row items-center justify-between overflow-hidden px-1"
          >
            <Each of={props.voice.waveformLevels()} key={(_, i) => i}>
              {(lv) => <WaveformBar level={lv} />}
            </Each>
          </View>
        </If>
      </View>

      <View class="shrink-0 flex-row items-center gap-1.5">
        <Button
          testID="voice-done"
          accessibilityLabel="停止并保留文字"
          disabled={isFinishing()}
          onPress={props.voice.finish}
          class={`h-8 w-8 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
        >
          <View style={{ width: 11, height: 11, borderRadius: 3 }} class="bg-foreground" />
        </Button>
        <Button
          testID="voice-send"
          accessibilityLabel="停止并发送"
          disabled={isFinishing()}
          onPress={() => (props.onSend ? props.onSend() : props.voice.finish())}
          class="h-8 w-8 shrink-0 items-center justify-center rounded-full bg-foreground active:opacity-80"
        >
          <Icon name="arrow-up" size={16} tone="primary-fg" />
        </Button>
      </View>
    </View>
  );
}
