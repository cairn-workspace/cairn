import { cleanup, createMotion, Easing, effect, reduceMotion, signal, Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { SLIDE_REST_MS, slideMs, slidesWhenLong } from "../lib/notice-line";
import { FloatingSurface } from "./floating-primitives";
import { Icon, NoticeSeal } from "./icons";
import { Spinner } from "./loading";
import { noticeInk, type NoticeTone } from "./surface-tokens";

const RADIUS = 18;
const MAX_WIDTH = 400;
const FADE_PX = 14;

function SlidingLine(props: { text: string; ink: string }) {
  const room = signal(0);
  const natural = signal(0);
  const slide = createMotion({ initial: { translateX: 0 } });
  const over = () => (room() > 0 ? Math.max(0, natural() - room()) : 0);
  const fade = () => Math.round((FADE_PX / Math.max(room(), 1)) * 100);
  effect(() => {
    const far = over();
    slide.reset();
    if (far <= 1) return;
    const travel = far + FADE_PX;
    const ms = slideMs(travel);
    let left = false;
    let timer: ReturnType<typeof setTimeout>;
    const go = () => {
      const [from, to] = left ? [-travel, 0] : [0, -travel];
      left = !left;
      void slide.play({ duration: ms, easing: Easing.linear, keyframes: { translateX: [from, to] } });
      timer = setTimeout(go, ms + SLIDE_REST_MS);
    };
    timer = setTimeout(go, SLIDE_REST_MS);
    cleanup(() => clearTimeout(timer));
  });
  return (
    <View
      class="min-w-0 shrink flex-row overflow-hidden"
      onLayout={(e) => room.set(e.bounds.size.width)}
      style={over() > 1 ? { maskImage: `linear-gradient(to right, transparent, black ${fade()}%, black ${100 - fade()}%, transparent)` } : undefined}
    >
      <View class="shrink-0" onLayout={(e) => natural.set(e.bounds.size.width)} style={[slide.style, { paddingLeft: over() > 1 ? FADE_PX : 0 }]}>
        <Text class="text-[13px] font-medium leading-[18px]" style={{ numberOfLines: 1, color: props.ink }}>
          {props.text}
        </Text>
      </View>
    </View>
  );
}

export function NoticePill(props: {
  testID: string;
  tone: NoticeTone;
  loading?: boolean;
  message: string;
  action?: { testID?: string; label: string; disabled?: boolean; onPress: () => void };
  close?: { testID: string; onPress: () => void };
  surfaceRef?: (el: ViewRef) => void;
  onMouseEnter?: () => void;
  onMouseLeave?: () => void;
}) {
  const ink = () => noticeInk(props.tone);
  const wraps = () => reduceMotion() || props.tone === "error" || props.tone === "warn" || !slidesWhenLong(props.message);
  return (
    <FloatingSurface preset="pill" surfaceRef={props.surfaceRef} style={{ borderRadius: RADIUS, maxWidth: MAX_WIDTH }}>
      <View
        testID={props.testID}
        role="status"
        accessibilityLabel={props.message}
        onMouseEnter={props.onMouseEnter}
        onMouseLeave={props.onMouseLeave}
        class={`min-h-9 max-w-full flex-row items-center gap-2 py-1.5 pl-2.5 ${props.action || props.close ? "pr-1.5" : "pr-3.5"}`}
      >
        <View class="h-4 w-4 shrink-0 items-center justify-center">
          <If when={props.loading} else={<NoticeSeal size={16} color={ink()} tone={props.tone} />}>
            <Spinner size={14} />
          </If>
        </View>
        <If when={wraps()} else={<SlidingLine text={props.message} ink={ink()} />}>
          <Text class="min-w-0 shrink text-[13px] font-medium leading-[18px]" style={{ numberOfLines: 4, color: ink() }}>
            {props.message}
          </Text>
        </If>
        <If when={props.action}>
          {(action) => (
            <Button
              testID={action().testID}
              accessibilityLabel={action().label}
              disabled={action().disabled}
              onPress={action().onPress}
              class={`ml-1.5 h-6 shrink-0 items-center justify-center rounded-full px-2.5 hover:opacity-75 active:opacity-60 ${action().disabled ? "opacity-50" : ""}`}
              style={{ backgroundColor: `${ink()}24` }}
            >
              <Text class="text-[13px] font-medium leading-[18px]" style={{ numberOfLines: 1, color: ink() }}>
                {action().label}
              </Text>
            </Button>
          )}
        </If>
        <If when={props.close}>
          {(close) => (
            <Button
              testID={close().testID}
              accessibilityLabel={t("updatedNotice.close")}
              onPress={close().onPress}
              class="h-6 w-6 shrink-0 items-center justify-center rounded-full bg-foreground/[0.07] hover:bg-foreground/[0.12] active:bg-foreground/[0.18]"
            >
              <Icon name="close" size={12} tone="fg" />
            </Button>
          )}
        </If>
      </View>
    </FloatingSurface>
  );
}
