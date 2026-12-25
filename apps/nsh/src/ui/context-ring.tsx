import { Canvas, type CanvasRenderingContext2D, signal, Text, token, View } from "nsh";
import type { CairnContextUsage } from "../api/types";
import { formatCompactTokens } from "../lib/format";
import { NativePressButton } from "./floating-primitives";
import { NativePopover } from "./primitives";

export function ContextRing(props: { context?: CairnContextUsage | null; zoom: number }) {

  const tokens = () => props.context?.tokens ?? props.context?.used ?? 0;
  const maxWin = () => props.context?.contextWindow ?? props.context?.limit ?? 0;
  const compactAt = () => props.context?.compactAt ?? 0;

  const pct = () => {
    if (typeof props.context?.ratio === "number" && props.context.ratio >= 0) {
      return Math.min(
        100,
        Math.round(props.context.ratio > 1 ? props.context.ratio : props.context.ratio * 100),
      );
    }
    if (maxWin() > 0 && tokens() >= 0) {
      return Math.min(100, Math.round((tokens() / maxWin()) * 100));
    }
    return 0;
  };

  const nearCompaction = () => pct() >= 75 || (compactAt() > 0 && tokens() >= compactAt() * 0.9);

  const drawRing = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const track = token("muted-foreground");
    const arc = nearCompaction() ? token("status-waiting") : token("foreground");
    const value = pct();
    cx.save();
    cx.scale(size.width / 18, size.height / 18);
    cx.beginPath();
    cx.arc(9, 9, 7, 0, Math.PI * 2);
    cx.strokeStyle = track;
    cx.globalAlpha = 0.3;
    cx.lineWidth = 2;
    cx.stroke();
    cx.globalAlpha = 1;
    if (value > 0) {
      const start = -Math.PI / 2;
      cx.beginPath();
      cx.arc(9, 9, 7, start, value >= 100 ? start + Math.PI * 2 : start + Math.PI * 2 * (value / 100));
      cx.strokeStyle = arc;
      cx.lineWidth = 2;
      cx.lineCap = "round";
      cx.stroke();
    }
    cx.restore();
  };

  const open = signal(false);
  const known = () => maxWin() > 0;
  const compactPct = () => (known() && compactAt() > 0 && compactAt() < maxWin() ? (compactAt() / maxWin()) * 100 : null);

  return (
    <NativePopover
      testID="context-usage"
      open={open()}
      onOpenChange={(next) => open.set(next)}
      zoom={props.zoom}
      width={264}
      estimatedHeight={compactPct() === null ? 62 : 88}
      placement="top"
      align="end"
      offset={10}
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativePressButton
          testID="context-ring-trigger"
          accessibilityLabel={`上下文已用 ${pct()}%（${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}）`}
          active={open()}
          onHover={warmAnchor}
          onPressDown={toggle}
          class="h-[30px] w-[30px] shrink-0 items-center justify-center rounded-full"
        >
          {measure}
          <Canvas style={{ width: 18, height: 18 }} draw={drawRing} />
        </NativePressButton>
      )}
    >
      <View class="gap-2.5 px-4 py-3.5">
        <View class="flex-row items-baseline gap-2">
          <Text class="flex-1 text-body font-medium text-foreground">{known() ? `上下文已用 ${pct()}%` : "上下文"}</Text>
          <Text class={`text-note text-muted-foreground ${known() ? "font-mono" : ""}`} style={known() ? { fontVariant: ["tabular-nums"] } : undefined}>
            {known() ? `${formatCompactTokens(tokens())} / ${formatCompactTokens(maxWin())}` : "发出消息后显示"}
          </Text>
        </View>
        <View class="relative h-1.5 rounded-full bg-fill-strong">
          <View
            class={`h-1.5 rounded-full ${nearCompaction() ? "bg-status-waiting" : "bg-foreground"}`}
            style={{ width: `${pct()}%`, minWidth: pct() > 0 ? 6 : 0 }}
          />
          <If when={compactPct() !== null}>
            <View class="w-[2px] rounded-full bg-muted-foreground" style={{ position: "absolute", top: -3, bottom: -3, left: `${compactPct() ?? 0}%` }} />
          </If>
        </View>
        <If when={compactPct() !== null}>
          <Text class="text-note text-muted-foreground">
            {tokens() < compactAt() ? `再用 ${formatCompactTokens(compactAt() - tokens())} 会自动压缩，对话不中断` : "下一轮会自动压缩，对话不中断"}
          </Text>
        </If>
      </View>
    </NativePopover>
  );
}
