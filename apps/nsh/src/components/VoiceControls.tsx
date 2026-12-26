import { cleanup, computed, createMotion, effect, type JSX, keymap, reduceMotion, signal, Text, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { voicePrefs } from "../lib/voice-prefs";
import { BAR_MS, type HeardLevel, type VoiceFallbackPrompt, voiceEngineItems, type VoiceInput } from "../lib/voice-input";
import { bootstrapData, openNativeMenu, openSettings } from "../store/app-store";
import { Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { NativeTooltip } from "../ui/native-tooltip";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";

const HOLD_THRESHOLD_MS = 300;
const BAR_MAX_HEIGHT = 20;

export function VoiceButton(props: { voice: VoiceInput; testID?: string }) {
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
      { label: t("voiceControls.settings"), onSelect: () => openSettings("voice") },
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
          <Text class="text-[12px] font-medium leading-[17px] text-popover-foreground">
            {t("voiceControls.tipHold")}
          </Text>
          <Text class="text-[12px] leading-[16px] text-muted-foreground">
            {t("voiceControls.tipSwitch")}
          </Text>
        </View>
      }
    >
      <Button
        testID={props.testID ?? "composer-mic-btn"}
        accessibilityLabel={t("voiceControls.label")}
        onPressDown={handleMouseDown}
        onPressUp={handleMouseUp}
        onPress={handlePress}
        onContextMenu={openEngineMenu}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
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
          <MacButton testID="voice-use-system" label={t("voiceControls.useSystem")} onPress={props.onUseSystem} />
        </If>
        <MacButton testID="voice-fallback-cancel" label={t("voiceControls.cancel")} onPress={props.onCancel} />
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

export function VoiceControls(props: { voice: VoiceInput; onSend: () => void; onClosed: () => void }) {
  const fade = createMotion({ initial: { opacity: 0 } });
  effect(() => {
    const open = props.voice.active();
    void fade
      .play({ keyframes: { opacity: [open ? 1 : 0] }, duration: open ? 200 : 140, easing: "easeOut" })
      .then(({ finished }) => {
        if (finished && !open) props.onClosed();
      });
  });
  effect(() => {
    if (!props.voice.active()) return;
    cleanup(
      keymap.bind({ escape: props.voice.cancel, enter: props.voice.finish }, { when: "always", overFocused: true }),
    );
  });
  const listening = () => props.voice.phase() === "listening";
  const finishing = () => props.voice.phase() === "finishing";

  return (
    <View
      testID={props.voice.active() ? "voice-controls" : "voice-controls-leaving"}
      style={{ opacity: fade.opacity, pointerEvents: props.voice.active() ? "auto" : "none" }}
      class="absolute inset-0 flex-row items-center gap-2"
    >
      <NativeTooltip text={t("voiceControls.cancelTooltip")} keys={["Esc"]}>
        <Button
          testID="voice-cancel"
          accessibilityLabel={t("voiceControls.cancelLabel")}
          onPress={props.voice.cancel}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.12]`}
        >
          <Icon name="close" size={18} />
        </Button>
      </NativeTooltip>
      <Waveform heard={props.voice.heard()} moving={listening()} />
      <NativeTooltip text={t("voiceControls.stopKeep")} keys={["↩"]}>
        <Button
          testID="voice-done"
          accessibilityLabel={finishing() ? t("voiceControls.finishing") : t("voiceControls.stopKeep")}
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
      <NativeTooltip text={t("voiceControls.stopSend")}>
        <Button
          testID="voice-send"
          accessibilityLabel={t("voiceControls.stopSend")}
          disabled={finishing()}
          onPress={props.onSend}
          class="h-7 w-7 shrink-0 items-center justify-center rounded-full bg-foreground active:opacity-80"
        >
          <Icon name="arrow-up" size={16} tone="primary-fg" />
        </Button>
      </NativeTooltip>
    </View>
  );
}

export function UnderVoice(props: { voice: VoiceInput; children?: JSX.Element }) {
  const fade = createMotion();
  const covered = signal(false);
  effect(() => {
    const listening = props.voice.active();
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
      style={{ opacity: fade.opacity, pointerEvents: props.voice.active() ? "none" : "auto" }}
      class="h-7 flex-row items-center gap-0.5"
    >
      <If when={!covered()}>{props.children}</If>
    </View>
  );
}

export function TtsToggleButton(props: {
  enabled: () => boolean;
  speaking: () => boolean;
  onToggle: () => void;
  onStop: () => void;
  testID?: string;
}) {
  const tip = () =>
    props.speaking()
      ? t("voiceControls.ttsStop")
      : props.enabled()
        ? t("voiceControls.ttsOn")
        : t("voiceControls.ttsOff");
  return (
    <NativeTooltip text={tip()}>
      <Button
        testID={props.testID ?? "composer-tts-btn"}
        accessibilityLabel={t("voiceControls.ttsLabel")}
        onPress={() => {
          if (props.speaking()) props.onStop();
          else props.onToggle();
        }}
        class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${
          props.speaking() || props.enabled()
            ? "bg-foreground/[0.085] hover:bg-foreground/[0.12] active:bg-foreground/[0.16]"
            : `${FILL.idle} active:bg-foreground/[0.14]`
        }`}
      >
        <Icon name="volume" size={16} tone={props.speaking() || props.enabled() ? "fg" : "muted"} />
      </Button>
    </NativeTooltip>
  );
}
