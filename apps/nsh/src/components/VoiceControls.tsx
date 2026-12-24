import { cleanup, computed, createMotion, effect, type JSX, keymap, reduceMotion, signal, Text, untracked, View } from "nsh";
import { captionLine } from "../lib/caption-line";
import { voicePrefs } from "../lib/voice-prefs";
import { BAR_MS, type HeardLevel, type VoiceFallbackPrompt, voiceEngineItems, type VoiceInput } from "../lib/voice-input";
import type { VoiceConversation } from "../lib/voice-conversation";
import { bootstrapData, openNativeMenu, openSettings } from "../store/app-store";
import { Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { type RoundAction, RoundButton } from "../ui/round-button";
import { TALK_GLOW } from "../ui/surface-tokens";
import { traceText } from "./WorkTrace";

const HOLD_THRESHOLD_MS = 300;
const BAR_MAX_HEIGHT = 20;

export function DictateButton(props: { testID: string; voice: VoiceInput }) {
  let pressDownAt = 0;
  let held = false;
  let holdTimer: ReturnType<typeof setTimeout> | undefined;
  const clearHold = () => {
    clearTimeout(holdTimer);
    holdTimer = undefined;
  };
  cleanup(clearHold);

  const holds = () => untracked(voicePrefs).triggerMode !== "click";
  const pressDown = () => {
    held = false;
    if (!holds() || untracked(props.voice.active)) return;
    pressDownAt = Date.now();
    clearHold();
    holdTimer = setTimeout(() => {
      holdTimer = undefined;
      props.voice.start();
    }, HOLD_THRESHOLD_MS);
  };
  const pressUp = () => {
    if (pressDownAt === 0) return;
    held = Date.now() - pressDownAt >= HOLD_THRESHOLD_MS;
    pressDownAt = 0;
    clearHold();
    if (held && untracked(props.voice.active)) props.voice.finish();
  };
  const press = () => {
    if (held) {
      held = false;
      return;
    }
    if (untracked(props.voice.active)) props.voice.finish();
    else if (untracked(voicePrefs).triggerMode !== "hold") props.voice.start();
  };
  const action = (): RoundAction => {
    if (!props.voice.active()) return { id: props.testID, label: "语音输入", mark: "dictate", onPress: press };
    const finishing = props.voice.phase() === "finishing";
    return {
      id: "voice-done",
      label: finishing ? "正在整理" : "停止并保留文字",
      mark: finishing ? "busy" : "stop",
      disabled: finishing,
      keys: ["↩"],
      onPress: press,
    };
  };

  return (
    <RoundButton
      action={action()}
      tooltip={props.voice.active() ? undefined : "点击听写，按住说话，右键换引擎"}
      onPressDown={pressDown}
      onPressUp={pressUp}
      onContextMenu={() =>
        openNativeMenu([
          ...voiceEngineItems(bootstrapData()?.machines ?? []),
          null,
          { label: "语音设置…", onSelect: () => openSettings("voice") },
        ])
      }
    />
  );
}

export function TalkMicButton(props: { talk: VoiceConversation }) {
  let pressedAt = 0;
  let holding = false;
  const pressDown = () => {
    if (!untracked(props.talk.muted)) return;
    pressedAt = Date.now();
    holding = true;
    props.talk.hold();
  };
  const pressUp = () => {
    if (!holding) return;
    if (Date.now() - pressedAt < HOLD_THRESHOLD_MS) props.talk.keepOpen();
    else props.talk.release();
  };
  const press = () => {
    if (!holding) props.talk.toggleMute();
    holding = false;
  };
  const off = () => props.talk.muted() && !props.talk.holding();
  return (
    <RoundButton
      action={{ id: "talk-mic", label: off() ? traceText().voiceUnmute : traceText().voiceMute, mark: off() ? "muted" : "dictate", keys: ["⇧", "⌘", "D"], onPress: press }}
      onPressDown={pressDown}
      onPressUp={pressUp}
    />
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

const TALK_BARS = [0.3, 0.6, 1, 0.6, 0.3] as const;

function TalkBars(props: { speaking: boolean }) {
  return (
    <View testID="talk-bars" accessibilityElementsHidden class="h-5 shrink-0 flex-row items-center gap-[2px]">
      <Each of={TALK_BARS} key={(_, index) => index}>
        {(size, index) => <TalkBar height={size() * BAR_MAX_HEIGHT} delay={index() * 110} speaking={props.speaking} />}
      </Each>
    </View>
  );
}

function TalkBar(props: { height: number; delay: number; speaking: boolean }) {
  const swing = createMotion({ initial: { scaleY: 0.3 } });
  effect(() => {
    const speaking = props.speaking;
    if (reduceMotion()) return;
    void swing.play({
      keyframes: { scaleY: speaking ? [0.35, 1, 0.5, 0.85, 0.35] : [0.25, 0.5, 0.25] },
      duration: speaking ? 900 : 1400,
      delay: props.delay,
      easing: "easeInOut",
      iterations: "infinite",
    });
    cleanup(() => swing.stop());
  });
  return <View class="rounded-full bg-foreground" style={{ width: BAR_WIDTH, height: props.height, transform: swing.transform }} />;
}

export function VoiceStrip(props: { voice: VoiceInput; talk: VoiceConversation }) {
  const shown = signal<"voice" | "talk" | null>(null);
  effect(() => {
    if (props.talk.active()) shown.set("talk");
    else if (props.voice.active()) shown.set("voice");
  });
  effect(() => {
    if (props.talk.active()) {
      cleanup(keymap.bind({ escape: props.talk.end, enter: props.talk.saidIt }, { when: "always", overFocused: true }));
    } else if (props.voice.active()) {
      cleanup(keymap.bind({ escape: props.voice.cancel, enter: props.voice.finish }, { when: "always", overFocused: true }));
    }
  });
  return (
    <If when={shown()}>
      {(use) => <StripLine use={use()} voice={props.voice} talk={props.talk} onClosed={() => shown.set(null)} />}
    </If>
  );
}

function TalkLine(props: { children: JSX.Element }) {
  return (
    <Text testID="talk-line" class="min-w-0 flex-1 text-lead text-muted-foreground" style={{ numberOfLines: 1 }}>
      {props.children}
    </Text>
  );
}

function RollingCaption(props: { sentence: string; part: number | null }) {
  const line = () => captionLine(props.sentence, props.part);
  return (
    <TalkLine>
      <Text class="text-muted-foreground/20">{line().gone}</Text>
      <Text class="text-muted-foreground/55">{line().going}</Text>
      {line().now}
    </TalkLine>
  );
}

function StripLine(props: { use: "voice" | "talk"; voice: VoiceInput; talk: VoiceConversation; onClosed: () => void }) {
  const open = () => props.voice.active() || props.talk.active();
  const motion = createMotion({ initial: { opacity: 0, translateX: reduceMotion() ? 0 : 16 } });
  effect(() => {
    const on = open();
    void motion
      .play({ keyframes: on ? { opacity: [1], translateX: [0] } : { opacity: [0] }, duration: on ? 260 : 140, easing: "easeOut" })
      .then(({ finished }) => {
        if (finished && !on) props.onClosed();
      });
  });
  const waiting = () => props.use === "talk" && (props.talk.phase() === "thinking" || props.talk.phase() === "speaking");
  const speaking = () => props.talk.phase() === "speaking";
  const muted = () => props.use === "talk" && !waiting() && props.talk.muted();
  return (
    <View
      testID={`${props.use}-controls${open() ? "" : "-leaving"}`}
      style={{ opacity: motion.opacity, transform: motion.transform, pointerEvents: "none" }}
      class="absolute inset-0 flex-row items-center gap-2.5 pl-2 pr-1.5"
    >
      <If when={muted()}>
        <Text testID="talk-muted" class="min-w-0 flex-1 text-lead text-muted-foreground" style={{ numberOfLines: 1 }}>
          {traceText().voiceMuted}
        </Text>
      </If>
      <If when={!waiting() && !muted()}>
        <Waveform heard={props.voice.heard()} moving={props.voice.phase() === "listening"} />
      </If>
      <If when={waiting()}>
        <TalkBars speaking={speaking() && props.talk.caption() !== ""} />
        <If when={speaking() ? props.talk.caption() : ""} else={<TalkLine>{traceText().thinking}</TalkLine>}>
          {(sentence) => <RollingCaption sentence={sentence()} part={props.talk.spokenPart()} />}
        </If>
      </If>
    </View>
  );
}

const GLOW_HEIGHT = 300;
const BUTTON_CENTER = 18;

export function TalkGlow(props: { talk: VoiceConversation; voice: VoiceInput; width: number }) {
  const alive = signal(false);
  effect(() => {
    if (props.talk.active()) alive.set(true);
  });
  return (
    <If when={alive()}>
      <GlowLight talk={props.talk} voice={props.voice} width={props.width} onClosed={() => alive.set(false)} />
    </If>
  );
}

function GlowLight(props: { talk: VoiceConversation; voice: VoiceInput; width: number; onClosed: () => void }) {
  const spread = createMotion({ initial: { opacity: 0, scale: reduceMotion() ? 1 : 0.08 } });
  const breath = createMotion({ initial: { opacity: 1 } });
  effect(() => {
    const on = props.talk.active();
    void spread
      .play({ keyframes: on ? { opacity: [1], scale: [1] } : { opacity: [0] }, duration: on ? 620 : 220, easing: "easeOut" })
      .then(({ finished }) => {
        if (finished && !on) props.onClosed();
      });
  });
  const waiting = () => props.talk.phase() === "thinking" || props.talk.phase() === "speaking";
  effect(() => {
    if (!waiting() || reduceMotion()) return;
    const speaking = props.talk.phase() === "speaking";
    void breath.play({
      keyframes: { opacity: speaking ? [0.6, 1, 0.6] : [0.3, 0.6, 0.3] },
      duration: speaking ? 1100 : 2200,
      easing: "easeInOut",
      iterations: "infinite",
    });
    cleanup(() => {
      breath.stop();
      void breath.play({ keyframes: { opacity: [1] }, duration: 160, easing: "easeOut" });
    });
  });
  const loudness = () => {
    if (props.talk.phase() !== "listening") return 1;
    if (props.talk.muted()) return 0.25;
    return 0.45 + 0.55 * Math.min(1, props.voice.heard().at(-1)?.level ?? 0);
  };
  return (
    <View testID="talk-glow" accessibilityElementsHidden class="absolute inset-0 overflow-hidden" style={{ pointerEvents: "none", borderRadius: 18, borderCurve: "continuous" }}>
      <View
        class="absolute transition-opacity duration-150"
        style={{ width: props.width * 2, height: GLOW_HEIGHT, right: BUTTON_CENTER - props.width, bottom: BUTTON_CENTER - GLOW_HEIGHT / 2, opacity: loudness() }}
      >
        <View class="absolute inset-0" style={{ opacity: breath.opacity }}>
          <View class="absolute inset-0" style={{ ...TALK_GLOW, opacity: spread.opacity, transform: spread.transform }} />
        </View>
      </View>
    </View>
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
        .play({ keyframes: { opacity: [listening ? 0 : 1] }, duration: listening ? 120 : 200, delay: listening ? 0 : 120, easing: "easeOut" })
        .then(({ finished }) => {
          if (finished && listening) covered.set(true);
        });
    });
  });
  return (
    <View
      style={{ opacity: fade.opacity, pointerEvents: props.covered ? "none" : "box-none" }}
      class="h-7 min-w-0 flex-row items-center justify-end"
    >
      <If when={!covered()}>{props.children}</If>
    </View>
  );
}
