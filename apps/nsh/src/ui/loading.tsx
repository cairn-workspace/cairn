import { Image, Text, token, View } from "nsh";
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

export function SkeletonRows(props: { count?: number; icon?: boolean; label: string }) {
  const rows = () => Array.from({ length: props.count ?? 4 }, (_, i) => ROW_WIDTHS[i % ROW_WIDTHS.length]);
  return (
    <View testID="skeleton-rows" role="status" accessibilityLabel={props.label} class="gap-1">
      <Each of={rows()} key={(_, i) => String(i)}>
        {(width) => (
          <View class="h-11 flex-row items-center gap-3 px-2">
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
