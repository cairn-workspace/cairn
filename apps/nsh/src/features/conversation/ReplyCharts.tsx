import { Canvas, type CanvasRenderingContext2D, cleanup, colorScheme, computed, reduceMotion, signal, Text, token, untracked, View } from "nsh";
import { t } from "../../i18n";
import { CHART_COLORS, chartData, labelStride, valueRange } from "../../lib/reply-ui/chart";
import { drawSvg, viewBoxOf } from "../../lib/reply-ui/drawing";
import type { UiView } from "../../lib/reply-ui/element";
import { drawingEntrances } from "../../lib/reply-ui/entrances";
import { APPEAR_MS } from "../../ui/appear";
import { Skeleton } from "../../ui/loading";

const FONT = "-apple-system, 'PingFang SC', 'Segoe UI', 'Microsoft YaHei UI', sans-serif";
const LABEL = `12px ${FONT}`;
const VALUE = `600 12px ${FONT}`;
const PLOT_PX = 190;
const TOP = 14;
const BOTTOM = 26;
const DOT = 4;
const COLUMN_MAX = 24;
const BAR_ROW = 32;

const ink = () => ({
  foreground: token("foreground"),
  muted: token("muted-foreground"),
  surface: token("background"),
  font: FONT,
});

const palette = () => CHART_COLORS[colorScheme() === "dark" ? "dark" : "light"];

function rule(cx: CanvasRenderingContext2D, strength: number, from: [number, number], to: [number, number]) {
  cx.globalAlpha = strength;
  cx.strokeStyle = token("foreground");
  cx.lineWidth = 1;
  cx.beginPath();
  cx.moveTo(...from);
  cx.lineTo(...to);
  cx.stroke();
  cx.globalAlpha = 1;
}

const clipped = (text: string, most = 14) => (text.length > most ? `${text.slice(0, most - 1)}…` : text);

function tooltip(cx: CanvasRenderingContext2D, lines: string[], x: number, y: number, width: number) {
  cx.font = VALUE;
  const room = Math.max(...lines.map((line) => cx.measureText(line).width)) + 18;
  const height = lines.length * 17 + 9;
  const left = Math.max(0, Math.min(width - room, x - room / 2));
  const top = y - height - 12 < 0 ? y + 14 : y - height - 12;
  cx.fillStyle = token("foreground");
  cx.beginPath();
  cx.roundRect(left, top, room, height, 8);
  cx.fill();
  cx.fillStyle = token("background");
  cx.textAlign = "left";
  cx.textBaseline = "middle";
  lines.forEach((line, index) => cx.fillText(line, left + 9, top + 13 + index * 17));
}

function Legend(props: { view: UiView }) {
  const series = () => chartData(props.view).series;
  return (
    <If when={series().length > 1}>
      <View class="flex-row flex-wrap gap-x-4 gap-y-1">
        <Each of={series()} key="index">
          {(one, index) => (
            <View class="flex-row items-center gap-1.5">
              <View class="h-2 w-2 rounded-full" style={{ backgroundColor: palette()[index()] }} />
              <Text class="text-[13px] text-muted-foreground">{one().label}</Text>
            </View>
          )}
        </Each>
      </View>
    </If>
  );
}

const readout = (view: UiView, data: ReturnType<typeof chartData>, index: number) =>
  data.series.flatMap((one) => {
    const value = one.values[index];
    if (value === null || value === undefined) return [];
    return [`${data.series.length > 1 ? one.label : data.labels[index]}  ${view.format(value)}`];
  });

function ChartTitle(props: { view: UiView }) {
  return (
    <If when={props.view.words("title")}>
      <Text testID="reply-chart-title" class="text-[14px] font-semibold leading-[20px] text-foreground">
        {props.view.words("title")}
      </Text>
    </If>
  );
}

export function LineChart(props: { view: UiView }) {
  const data = computed(() => chartData(props.view));
  const hovered = signal<number | null>(null);
  const width = signal(0);
  let left = 40;
  const selected = () => {
    const value = props.view.attr("selected");
    if (value === undefined) return null;
    if (typeof value === "number" && value >= 0 && value < data().labels.length) return value;
    const byLabel = data().labels.indexOf(String(value));
    return byLabel >= 0 ? byLabel : null;
  };
  const indexAt = (x: number) => {
    const last = data().labels.length - 1;
    if (last < 0) return null;
    const step = (width() - left - 14) / Math.max(1, last);
    return Math.max(0, Math.min(last, Math.round((x - left) / step)));
  };
  const draw = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const { labels, series } = data();
    const ticks = valueRange(series, props.view.flag("fromZero"));
    const colors = palette();
    const { muted, surface } = ink();
    const low = ticks[0]!;
    const high = ticks.at(-1)!;
    const floor = size.height - BOTTOM;
    cx.font = LABEL;
    left = Math.ceil(Math.max(...ticks.map((tick) => cx.measureText(props.view.format(tick)).width))) + 12;
    const right = size.width - 14;
    const px = (index: number) => (labels.length < 2 ? (left + right) / 2 : left + ((right - left) * index) / (labels.length - 1));
    const py = (value: number) => floor - ((floor - TOP) * (value - low)) / (high - low);
    cx.textBaseline = "middle";
    cx.lineWidth = 1;
    for (const tick of ticks) {
      rule(cx, 0.09, [left, py(tick)], [size.width, py(tick)]);
      cx.fillStyle = muted;
      cx.textAlign = "right";
      cx.fillText(props.view.format(tick), left - 10, py(tick));
    }
    const stride = labelStride(labels.length, right - left, Math.max(...labels.map((label) => cx.measureText(clipped(label)).width), 1));
    labels.forEach((label, index) => {
      if (index % stride !== 0) return;
      const half = cx.measureText(clipped(label)).width / 2;
      cx.fillStyle = muted;
      cx.textAlign = "center";
      cx.fillText(clipped(label), Math.min(size.width - half, px(index)), size.height - 9);
    });
    const focus = hovered() ?? selected();
    if (hovered() !== null) rule(cx, 0.25, [px(hovered()!), TOP - 6], [px(hovered()!), floor]);
    const dots = labels.length <= 16;
    series.forEach((one, order) => {
      const color = colors[order]!;
      const points = one.values.map((value, index) => (value === null ? null : ([px(index), py(value)] as const)));
      const trace = () => {
        cx.beginPath();
        let open = false;
        for (const point of points) {
          if (!point) open = false;
          else if (open) cx.lineTo(point[0], point[1]);
          else {
            cx.moveTo(point[0], point[1]);
            open = true;
          }
        }
      };
      if (series.length === 1 && points.length > 1 && points.every(Boolean)) {
        trace();
        cx.lineTo(points.at(-1)![0], floor);
        cx.lineTo(points[0]![0], floor);
        cx.closePath();
        const wash = cx.createLinearGradient(0, TOP, 0, floor);
        wash.addColorStop(0, `${color}26`);
        wash.addColorStop(1, `${color}00`);
        cx.fillStyle = wash;
        cx.fill();
      }
      trace();
      cx.strokeStyle = color;
      cx.lineWidth = 2;
      cx.lineCap = "round";
      cx.lineJoin = "round";
      cx.stroke();
      points.forEach((point, index) => {
        if (!point || !(dots || index === focus)) return;
        cx.beginPath();
        cx.arc(point[0], point[1], DOT + 2, 0, Math.PI * 2);
        cx.fillStyle = surface;
        cx.fill();
        cx.beginPath();
        cx.arc(point[0], point[1], DOT, 0, Math.PI * 2);
        cx.fillStyle = color;
        cx.fill();
        if (index !== focus) return;
        cx.beginPath();
        cx.arc(point[0], point[1], DOT + 4, 0, Math.PI * 2);
        cx.lineWidth = 1.5;
        cx.strokeStyle = color;
        cx.stroke();
      });
    });
    const at = hovered();
    if (at === null) return;
    const lines = readout(props.view, data(), at);
    const tops = series.flatMap((one) => (one.values[at] === null || one.values[at] === undefined ? [] : [py(one.values[at])]));
    if (lines.length > 0) tooltip(cx, series.length > 1 ? [labels[at]!, ...lines] : lines, px(at), Math.min(...tops), size.width);
  };
  return (
    <View class="w-full gap-2">
      <ChartTitle view={props.view} />
      <Legend view={props.view} />
      <View
        testID="reply-line-chart"
        accessibilityLabel={t("replyCharts.lineLabel", { summary: data().labels.map((_, index) => readout(props.view, data(), index).join("，")).join("；") })}
        onLayout={(e) => width.set(e.bounds.size.width)}
        onMouseMove={(e) => hovered.set(indexAt(e.position.x))}
        onMouseLeave={() => hovered.set(null)}
        onPress={(e) => {
          const index = indexAt(e.position.x);
          if (index !== null) props.view.call("onSelect", index, props.view.list("data")[index]);
        }}
        class="w-full"
        style={{ height: PLOT_PX }}
      >
        <Canvas class="flex-1" draw={draw} />
      </View>
    </View>
  );
}

export function BarChart(props: { view: UiView }) {
  const data = computed(() => chartData(props.view));
  const hovered = signal<number | null>(null);
  const width = signal(0);
  const sideways = () => props.view.flag("horizontal") || (data().labels.length > 0 && data().labels.some((label) => label.length > 7));
  const height = () => (sideways() ? data().labels.length * Math.max(BAR_ROW, data().series.length * 16 + 14) + 4 : PLOT_PX);
  let left = 40;
  const indexAt = (x: number, y: number) => {
    const count = data().labels.length;
    if (count === 0) return null;
    const index = sideways() ? Math.floor((y / height()) * count) : Math.floor(((x - left) / Math.max(1, width() - left)) * count);
    return index >= 0 && index < count ? index : null;
  };
  const bar = (cx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, radii: number[]) => {
    cx.beginPath();
    cx.roundRect(x, y, w, h, radii);
    cx.fill();
  };
  const drawRows = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const { labels, series } = data();
    const { foreground, muted } = ink();
    const colors = palette();
    const high = Math.max(...series.flatMap((one) => one.values.map((value) => value ?? 0)), 0) || 1;
    cx.font = LABEL;
    left = Math.min(size.width * 0.38, Math.max(...labels.map((label) => cx.measureText(clipped(label, 18)).width), 0) + 14);
    const ends = Math.max(...series.flatMap((one) => one.values.map((value) => cx.measureText(value === null ? "" : props.view.format(value)).width)), 0) + 14;
    const band = size.height / Math.max(1, labels.length);
    const thick = Math.min(18, (band - 12) / series.length - 2);
    labels.forEach((label, index) => {
      const middle = band * (index + 0.5);
      cx.textBaseline = "middle";
      cx.textAlign = "left";
      cx.fillStyle = foreground;
      cx.font = LABEL;
      cx.fillText(clipped(label, 18), 0, middle);
      series.forEach((one, order) => {
        const value = one.values[index];
        if (value === null || value === undefined) return;
        const top = middle - (series.length * (thick + 2) - 2) / 2 + order * (thick + 2);
        const long = Math.max(2, ((size.width - left - ends) * Math.max(0, value)) / high);
        cx.fillStyle = colors[order]!;
        cx.globalAlpha = hovered() === null || hovered() === index ? 1 : 0.45;
        bar(cx, left, top, long, thick, [0, 4, 4, 0]);
        cx.globalAlpha = 1;
        cx.fillStyle = muted;
        cx.fillText(props.view.format(value), left + long + 8, top + thick / 2);
      });
    });
  };
  const drawColumns = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) => {
    const { labels, series } = data();
    const { foreground, muted } = ink();
    const colors = palette();
    const ticks = valueRange(series, true);
    const low = ticks[0]!;
    const high = ticks.at(-1)!;
    const floor = size.height - BOTTOM;
    const direct = series.length === 1 && labels.length <= 12;
    cx.font = LABEL;
    left = direct ? 0 : Math.ceil(Math.max(...ticks.map((tick) => cx.measureText(props.view.format(tick)).width))) + 12;
    const py = (value: number) => floor - ((floor - TOP) * (value - low)) / (high - low);
    cx.textBaseline = "middle";
    cx.lineWidth = 1;
    for (const tick of ticks) {
      if (direct && tick !== 0) continue;
      rule(cx, tick === 0 ? 0.2 : 0.09, [left, py(tick)], [size.width, py(tick)]);
      if (direct) continue;
      cx.fillStyle = muted;
      cx.textAlign = "right";
      cx.fillText(props.view.format(tick), left - 10, py(tick));
    }
    const band = (size.width - left) / Math.max(1, labels.length);
    const thick = Math.max(2, Math.min(COLUMN_MAX, (band - 8) / series.length - 2));
    const stride = labelStride(labels.length, size.width - left, Math.max(...labels.map((label) => cx.measureText(label).width), 1));
    labels.forEach((label, index) => {
      const middle = left + band * (index + 0.5);
      cx.globalAlpha = 1;
      cx.textAlign = "center";
      cx.fillStyle = muted;
      cx.font = LABEL;
      if (index % stride === 0) cx.fillText(label, middle, size.height - 9);
      series.forEach((one, order) => {
        const value = one.values[index];
        if (value === null || value === undefined) return;
        const x = middle - (series.length * (thick + 2) - 2) / 2 + order * (thick + 2);
        cx.fillStyle = colors[order]!;
        cx.globalAlpha = hovered() === null || hovered() === index ? 1 : 0.45;
        const y = Math.min(py(0), py(value));
        const tall = Math.abs(py(value) - py(0));
        bar(cx, x, y, thick, tall, value < 0 ? [0, 0, 4, 4] : [4, 4, 0, 0]);
        cx.globalAlpha = 1;
        if (!direct) return;
        cx.fillStyle = foreground;
        cx.font = VALUE;
        cx.fillText(props.view.format(value), middle, value < 0 ? y + tall + 9 : y - 9);
      });
    });
    const at = hovered();
    if (at === null || direct) return;
    tooltip(cx, [labels[at]!, ...readout(props.view, data(), at)], left + band * (at + 0.5), TOP + 30, size.width);
  };
  return (
    <View class="w-full gap-2">
      <ChartTitle view={props.view} />
      <Legend view={props.view} />
      <View
        testID="reply-bar-chart"
        accessibilityLabel={t("replyCharts.barLabel", { summary: data().labels.map((label, index) => `${label} ${readout(props.view, data(), index).join("，")}`).join("；") })}
        onLayout={(e) => width.set(e.bounds.size.width)}
        onMouseMove={(e) => hovered.set(indexAt(e.position.x, e.position.y))}
        onMouseLeave={() => hovered.set(null)}
        onPress={(e) => {
          const index = indexAt(e.position.x, e.position.y);
          if (index !== null) props.view.call("onSelect", index, props.view.list("data")[index]);
        }}
        class="w-full"
        style={{ height: height() }}
      >
        <Canvas class="flex-1" draw={(cx, size) => (sideways() ? drawRows(cx, size) : drawColumns(cx, size))} />
      </View>
    </View>
  );
}

const RANGE_TONES: Record<string, number> = { bad: 1, good: 2, warning: 3 };

const edgeOf = (at: string) => (Number.parseFloat(at) < 4 ? "items-start" : Number.parseFloat(at) > 96 ? "items-end" : "items-center");
const wordsAt = (at: string) => (Number.parseFloat(at) < 4 ? "text-left" : Number.parseFloat(at) > 96 ? "text-right" : "text-center");

export function Ranges(props: { view: UiView }) {
  const rows = () => props.view.list("rows") as { label?: string; from?: number; to?: number; spans?: [number, number][]; tone?: string }[];
  const min = () => props.view.number("min", 0);
  const max = () => Math.max(min() + 1, props.view.number("max", 100));
  const share = (value: number) => Math.max(0, Math.min(1, (value - min()) / (max() - min())));
  const percent = (value: number): `${number}%` => `${share(value) * 100}%`;
  const spans = (row: ReturnType<typeof rows>[number]) => (Array.isArray(row.spans) ? row.spans : [[Number(row.from), Number(row.to)] as [number, number]]).filter((span) => span.every(Number.isFinite));
  const tickAt = (tick: unknown, index: number): `${number}%` => {
    if (typeof tick === "number") return percent(tick);
    const at = (tick as { value?: unknown } | null)?.value;
    return typeof at === "number" ? percent(at) : `${(index / Math.max(1, props.view.list("ticks").length - 1)) * 100}%`;
  };
  const tickText = (tick: unknown) => (typeof tick === "number" ? props.view.format(tick) : String((tick as { label?: unknown } | null)?.label ?? tick));
  const marker = () => (props.view.has("marker") ? props.view.number("marker", min()) : null);
  return (
    <View testID="reply-ranges" class="w-full gap-2">
      <ChartTitle view={props.view} />
      <Each of={rows()} key="index">
        {(row) => (
          <View class="flex-row items-center gap-3">
            <Text class="w-[88px] shrink-0 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>{row().label ?? ""}</Text>
            <View class="relative h-3 flex-1 rounded-[3px] bg-foreground/[0.07]">
              <Each of={spans(row())} key="index">
                {(span) => (
                  <View
                    class="absolute top-0 h-3 rounded-[3px]"
                    style={{ left: percent(span()[0]), width: `${(share(span()[1]) - share(span()[0])) * 100}%`, backgroundColor: palette()[RANGE_TONES[row().tone ?? ""] ?? 0] }}
                  />
                )}
              </Each>
              <If when={marker() !== null}>
                <View class="absolute h-4 w-[2px] rounded-full bg-foreground" style={{ top: -2, left: percent(marker()!) }} />
              </If>
            </View>
          </View>
        )}
      </Each>
      <If when={props.view.list("ticks").length > 0}>
        <View class="relative ml-[100px] h-4">
          <Each of={props.view.list("ticks")} key="index">
            {(tick, index) => (
              <View class={`absolute top-0 w-0 ${edgeOf(tickAt(tick(), index()))}`} style={{ left: tickAt(tick(), index()) }}>
                <Text class={`w-[64px] ${wordsAt(tickAt(tick(), index()))} text-[12px] text-muted-foreground`} style={{ numberOfLines: 1 }}>{tickText(tick())}</Text>
              </View>
            )}
          </Each>
        </View>
      </If>
    </View>
  );
}

export function ReplyDrawing(props: { view: UiView }) {
  const width = signal(0);
  const clock = signal(0);
  const covered = signal(!untracked(() => props.view.arriving));
  const entrances = drawingEntrances(reduceMotion() ? 0 : APPEAR_MS);
  let frame: number | undefined;
  cleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
  const step = () => {
    frame = undefined;
    clock.update((now) => now + 1);
    if (entrances.started() && !entrances.moving(Date.now())) covered.set(true);
  };
  const box = () => viewBoxOf(props.view);
  const size = () => {
    const scale = Math.min(1.5, width() / box().width);
    return { width: Math.round(box().width * scale), height: Math.round(box().height * scale) };
  };
  const paint = (cx: CanvasRenderingContext2D, room: { width: number }) => {
    clock();
    const now = Date.now();
    const animated = props.view.arriving;
    drawSvg(cx, props.view, room.width / box().width, ink(), animated ? (path) => entrances.shown(path, now) : undefined);
    if (animated && frame === undefined && (entrances.moving(now) || (entrances.started() && !untracked(covered)))) frame = requestAnimationFrame(step);
  };
  return (
    <View
      testID="reply-drawing"
      accessibilityLabel={props.view.words("aria-label") || t("replyCharts.illustration")}
      class="w-full items-center"
      onLayout={(e) => width.set(e.bounds.size.width)}
    >
      <If when={width() > 0}>
        <View style={size()}>
          <If when={!covered()}>
            <View testID="reply-drawing-waiting" class="absolute left-0 top-0">
              <Skeleton width={size().width} height={size().height} radius={10} />
            </View>
          </If>
          <Canvas class="overflow-hidden rounded-[10px]" style={size()} draw={paint} />
        </View>
      </If>
    </View>
  );
}
