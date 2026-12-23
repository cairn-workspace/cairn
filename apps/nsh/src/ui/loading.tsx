import { cleanup, createMotion, Easing, effect, Image, reduceMotion, signal, Text, type TextStyle, token, View } from "nsh";
import { hasNativeControls, NativeSpinner } from "./native-controls";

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
        animationName: "spin",
        animationDuration: "800ms",
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

const RING_DASHES = 8;
const RING_RADIUS = 5.4;
const RING_PERIOD = (2 * Math.PI * RING_RADIUS) / RING_DASHES;

function ringUri(): string {
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none" stroke="${token("muted-foreground")}" stroke-width="1.3" stroke-dasharray="${RING_PERIOD * 0.6} ${RING_PERIOD * 0.4}"><circle cx="8" cy="8" r="${RING_RADIUS}"/></svg>`,
  )}`;
}

export function DashedRing(props: { turning: boolean; testID?: string }) {
  return (
    <Image
      testID={props.testID}
      src={ringUri()}
      style={{
        width: 16,
        height: 16,
        animationName: props.turning && !reduceMotion() ? "spin" : "none",
        animationDuration: "6000ms",
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    />
  );
}

const GLINT = 110;
const GLINT_MS = 1500;
const GLINT_REST = 0.8;

export function ShimmerText(props: { children: string; class: string; style?: TextStyle; testID?: string }) {
  const width = signal(0);
  const glint = createMotion({ initial: { translateX: -GLINT } });
  const words = createMotion({ initial: { translateX: GLINT } });
  effect(() => {
    const across = width();
    if (across === 0 || reduceMotion()) return;
    const timing = { duration: GLINT_MS, easing: Easing.linear, iterations: "infinite", frameRate: 30 } as const;
    void glint.play({ ...timing, keyframes: { translateX: [-GLINT, { value: across, offset: GLINT_REST }, across] } });
    void words.play({ ...timing, keyframes: { translateX: [GLINT, { value: -across, offset: GLINT_REST }, -across] } });
    cleanup(() => {
      glint.stop();
      words.stop();
    });
  });
  return (
    <View class="relative overflow-hidden" onLayout={(e) => width.set(e.bounds.size.width)}>
      <Text testID={props.testID} class={`${props.class} opacity-75`} style={props.style}>
        {props.children}
      </Text>
      <If when={width() > 0 && !reduceMotion()}>
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          class="absolute bottom-0 left-0 top-0 overflow-hidden"
          style={{ width: GLINT, transform: glint.transform, maskImage: "linear-gradient(90deg, #0000 0%, #000 50%, #0000 100%)", pointerEvents: "none" }}
        >
          <View style={{ width: width(), transform: words.transform }}>
            <Text class={props.class} style={props.style}>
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
        animationName: "pulse",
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
