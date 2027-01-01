import { cleanup, colorScheme, computed, createMotion, Easing, effect, Image, signal, Text, type TextStyle, token, untracked, View } from "nsh";
import { isWindowsDesktop } from "../lib/platform/index";
import { motionActive } from "./app-focus";
import { hasNativeControls, NativeSpinner } from "./native-controls";
import { SHIMMER_MASK } from "./surface-tokens";

type SpinnerTone = "muted-foreground" | "primary-foreground";

function spinnerUri(tone: SpinnerTone): string {
  const stroke = token(tone);
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="${stroke}" stroke-width="1.75" stroke-linecap="round"><circle cx="8" cy="8" r="6" opacity="0.22"/><path d="M8 2a6 6 0 0 1 6 6"/></svg>`,
  )}`;
}

export function Spinner(props: { size?: number; tone?: SpinnerTone }) {
  const side = () => props.size ?? 14;
  if (hasNativeControls && props.tone !== "primary-foreground") {
    return <NativeSpinner testID="spinner" size={side()} style={{ width: side(), height: side() }} />;
  }
  return (
    <Image
      testID="spinner"
      src={spinnerUri(props.tone ?? "muted-foreground")}
      style={{
        width: side(),
        height: side(),
        animationName: motionActive() ? "spin" : "none",
        animationDuration: "800ms",
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

const GLINT = 288;
const GLINT_TRAVEL = 720;
const GLINT_MS = 1500;

export function ShimmerText(props: { children: string; class: string; style?: TextStyle; testID?: string }) {
  if (isWindowsDesktop()) {
    return (
      <View class="relative overflow-hidden">
        <Text testID={props.testID} class={`${props.class} text-foreground/65`} style={props.style}>
          {props.children}
        </Text>
      </View>
    );
  }
  const width = signal(0);
  const measured = computed(() => width() > 0);
  const active = computed(() => measured() && motionActive());
  const glint = createMotion({ initial: { translateX: -GLINT } });
  const words = createMotion({ initial: { translateX: GLINT } });
  effect(() => {
    if (!active()) return;
    const across = GLINT_TRAVEL - GLINT;
    const timing = { duration: GLINT_MS, easing: Easing.linear, iterations: "infinite", frameRate: 30 } as const;
    void glint.play({ ...timing, keyframes: { translateX: [-GLINT, across] } });
    void words.play({ ...timing, keyframes: { translateX: [GLINT, -across] } });
    cleanup(() => {
      glint.stop();
      words.stop();
    });
  });
  return (
    <View class="relative overflow-hidden" onLayout={(e) => { const next = e.bounds.size.width; if (untracked(width) !== next) width.set(next); }}>
      <Text testID={props.testID} class={`${props.class} ${active() ? "text-foreground/45" : "text-foreground/65"}`} style={props.style}>
        {props.children}
      </Text>
      <If when={active()}>
        <View
          testID="shimmer-overlay"
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          class="absolute bottom-0 left-0 top-0 overflow-hidden"
          style={{ width: GLINT, transform: glint.transform, maskImage: SHIMMER_MASK, pointerEvents: "none" }}
        >
          <View style={{ width: width(), transform: words.transform }}>
            <Text class={`${props.class} text-foreground`} style={props.style}>
              {props.children}
            </Text>
          </View>
        </View>
      </If>
    </View>
  );
}

export function LoadingLine(props: { label: string; testID?: string }) {
  return (
    <View testID={props.testID} role="status" class="flex-row items-center gap-2 py-1">
      <Spinner />
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
    </View>
  );
}

export function Skeleton(props: { width: number | `${number}%`; height: number; radius?: number }) {
  return (
    <View
      class="bg-foreground/[0.07]"
      style={{
        width: props.width,
        height: props.height,
        borderRadius: props.radius ?? 6,
        animationName: motionActive() ? "pulse" : "none",
        animationDuration: "1600ms",
        animationIterationCount: "infinite",
      }}
    />
  );
}

const ROW_WIDTHS = ["62%", "44%", "71%", "53%", "38%"] as const;

export function SkeletonRows(props: { count?: number; icon?: boolean; inGroup?: boolean; label: string }) {
  const rows = () => Array.from({ length: props.count ?? 4 }, (_, i) => ROW_WIDTHS[i % ROW_WIDTHS.length]);
  return (
    <View testID="skeleton-rows" role="status" accessibilityLabel={props.label} class={props.inGroup ? "py-1.5" : "gap-1"}>
      <Each of={rows()} key={(_, i) => String(i)}>
        {(width) => (
          <View class={`h-11 flex-row items-center gap-3 ${props.inGroup ? "" : "px-2"}`}>
            <If when={props.icon ?? true}>
              <Skeleton width={28} height={28} radius={8} />
            </If>
            <View class="flex-1 gap-1.5">
              <Skeleton width={width()} height={10} />
              <Skeleton width="28%" height={8} />
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}

export function SkeletonMessages(props: { label: string }) {
  return (
    <View testID="skeleton-messages" role="status" accessibilityLabel={props.label} class="gap-6 pt-2">
      <View class="items-end">
        <Skeleton width={260} height={40} radius={18} />
      </View>
      <View class="gap-2.5">
        <Skeleton width="86%" height={12} />
        <Skeleton width="92%" height={12} />
        <Skeleton width="58%" height={12} />
      </View>
      <View class="items-end">
        <Skeleton width={180} height={40} radius={18} />
      </View>
      <View class="gap-2.5">
        <Skeleton width="78%" height={12} />
        <Skeleton width="64%" height={12} />
      </View>
    </View>
  );
}

const TASK_SKELETON_WIDTHS = ["58%", "70%", "48%", "64%", "52%"] as const;

export function TaskSkeletonRows(props: { count?: number; label: string }) {
  const rows = () => Array.from({ length: props.count ?? 5 }, (_, i) => TASK_SKELETON_WIDTHS[i % TASK_SKELETON_WIDTHS.length]);
  const dark = () => colorScheme() === "dark";
  const iconBg = () => (dark() ? "rgba(255,255,255,0.09)" : "rgba(0,0,0,0.07)");
  const titleBg = () => (dark() ? "rgba(255,255,255,0.085)" : "rgba(0,0,0,0.07)");
  const detailBg = () => (dark() ? "rgba(255,255,255,0.06)" : "rgba(0,0,0,0.045)");
  return (
    <View testID="task-skeleton-rows" role="status" accessibilityLabel={props.label} class="gap-1.5 pt-1">
      <Each of={rows()} key={(_, i) => String(i)}>
        {(width) => (
          <View class="min-h-[60px] flex-row items-center gap-3.5 px-2.5 py-2">
            <View
              style={{
                width: 32,
                height: 32,
                borderRadius: 9,
                backgroundColor: iconBg(),
                animationName: motionActive() ? "pulse" : "none",
                animationDuration: "1800ms",
                animationIterationCount: "infinite",
              }}
            />
            <View class="flex-1 gap-2">
              <View
                style={{
                  width: width(),
                  height: 11,
                  borderRadius: 5,
                  backgroundColor: titleBg(),
                  animationName: motionActive() ? "pulse" : "none",
                  animationDuration: "1800ms",
                  animationIterationCount: "infinite",
                }}
              />
              <View
                style={{
                  width: "34%",
                  height: 9,
                  borderRadius: 4,
                  backgroundColor: detailBg(),
                  animationName: motionActive() ? "pulse" : "none",
                  animationDuration: "1800ms",
                  animationIterationCount: "infinite",
                }}
              />
            </View>
          </View>
        )}
      </Each>
    </View>
  );
}
