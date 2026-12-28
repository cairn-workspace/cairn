import { Canvas, type CanvasRenderingContext2D, colorScheme, computed, createMotion, Easing, effect, linkedSignal, reduceMotion, signal, Text, type TextLayoutLine, token, untracked, View } from "nsh";
import { STROKE_BLEED, type StrokeBox, strokeBoxes, strokeShape } from "../lib/marker-stroke";
import { panelResizing } from "../lib/panel-drag-collapse";
import { TEXT_SELECTION_CLASS, textSelectionStyle } from "./surface-tokens";

export interface MarkerRun {
  text: string;
  marked: boolean;
  bold?: boolean;
  italic?: boolean;
  code?: boolean;
}

const DRAW_AFTER_MS = 200;
const DRAW_PX_PER_MS = 1.1;
const FADE_MS = 320;
const PEN = Easing.bezier(0.35, 0.1, 0.25, 1);

export function strokeKey(index: number, scheme: string): string {
  return `${index}:${scheme}`;
}

function paint(cx: CanvasRenderingContext2D, box: StrokeBox, seed: number, ink: string) {
  const { top, end, bottom, start } = strokeShape(box.width, box.height, seed);
  const along = (points: [number, number][]) => {
    for (let i = 1; i < points.length; i += 1) {
      const [ax, ay] = points[i - 1]!;
      const [bx, by] = points[i]!;
      const middle = (ax + bx) / 2;
      cx.bezierCurveTo(middle, ay, middle, by, bx, by);
    }
  };
  cx.beginPath();
  cx.moveTo(top[0]![0], top[0]![1]);
  along(top);
  for (const [x, y] of end) cx.lineTo(x, y);
  cx.lineTo(bottom[0]![0], bottom[0]![1]);
  along(bottom);
  for (const [x, y] of start) cx.lineTo(x, y);
  cx.closePath();
  cx.fillStyle = ink;
  cx.fill();
}

function Stroke(props: { box: StrokeBox; seed: number; after: number; instant: boolean }) {
  const width = () => props.box.width + STROKE_BLEED * 2;
  const still = untracked(() => reduceMotion() || props.instant);
  const away = untracked(width);
  const cover = createMotion({ initial: { translateX: still ? 0 : -away } });
  const hold = createMotion({ initial: { translateX: still ? 0 : away } });
  if (!still) {
    const timing = { duration: Math.max(180, away / DRAW_PX_PER_MS), delay: untracked(() => props.after), easing: PEN };
    void cover.play({ ...timing, keyframes: { translateX: [-away, 0] } });
    void hold.play({ ...timing, keyframes: { translateX: [away, 0] } });
  }
  const size = () => ({ width: width(), height: props.box.height + STROKE_BLEED * 2 });
  return (
    <View testID="marker-stroke" style={{ position: "absolute", left: props.box.x - STROKE_BLEED, top: props.box.y - STROKE_BLEED, ...size() }}>
      <View class="overflow-hidden" style={[size(), cover.style]}>
        <View style={[size(), hold.style]}>
          <Canvas style={size()} draw={(cx) => paint(cx, props.box, props.seed, token("marker"))} />
        </View>
      </View>
    </View>
  );
}

function Runs(props: { runs: MarkerRun[] }) {
  return (
    <Each of={props.runs} key="index">
      {(run) => (
        <Text class={`${run().bold ? "font-semibold" : ""} ${run().italic ? "italic" : ""} ${run().code ? "font-mono text-[13px]" : ""}`}>{run().text}</Text>
      )}
    </Each>
  );
}

export function MarkerText(props: { runs: MarkerRun[]; on: boolean; class: string }) {
  const all = signal<TextLayoutLine[]>([]);
  const head = signal<TextLayoutLine[]>([]);
  const tail = signal<TextLayoutLine[]>([]);
  const start = () => props.runs.findIndex((run) => run.marked);
  const end = () => props.runs.findLastIndex((run) => run.marked) + 1;
  const liveBoxes = computed(() => (tail().length === 0 || (start() > 0 && head().length === 0) ? [] : strokeBoxes(all(), start() > 0 ? head() : [], tail())));
  const frozenBoxes = signal<StrokeBox[] | null>(null);
  let hasEntered = false;
  effect(() => {
    const resizing = panelResizing();
    if (resizing) {
      if (untracked(frozenBoxes) === null) frozenBoxes.set(untracked(liveBoxes));
      return;
    }
    if (untracked(frozenBoxes) !== null) frozenBoxes.set(null);
    if (liveBoxes().length > 0 && !hasEntered) {
      queueMicrotask(() => {
        hasEntered = true;
      });
    }
  });
  const boxes = () => frozenBoxes() ?? liveBoxes();
  const began = untracked(() => props.on);
  let shownFor = began;
  let fadeSeq = 0;
  const shown = linkedSignal(() => props.on || shownFor);
  const ink = createMotion({ initial: { opacity: began ? 1 : 0 } });
  effect(() => {
    if (props.on === shownFor) return;
    shownFor = props.on;
    const seq = ++fadeSeq;
    void ink
      .play({ duration: FADE_MS, easing: Easing.ease, keyframes: { opacity: shownFor ? [0, 1] : [1, 0] } })
      .then(() => {
        if (seq === fadeSeq && !shownFor) shown.set(false);
      });
  });
  const before = (index: number) => boxes().slice(0, index).reduce((sum, box) => sum + box.width / DRAW_PX_PER_MS, DRAW_AFTER_MS);
  return (
    <View>
      <If when={shown()}>
        <View style={{ position: "absolute", left: 0, right: 0, top: 0, opacity: 0, pointerEvents: "none" }} accessibilityElementsHidden>
          <If when={start() > 0}>
            <Text class={props.class} style={{ position: "absolute", left: 0, right: 0, top: 0 }} onTextLayout={(e) => head.set(e.lines)}><Runs runs={props.runs.slice(0, start())} /></Text>
          </If>
          <Text class={props.class} style={{ position: "absolute", left: 0, right: 0, top: 0 }} onTextLayout={(e) => tail.set(e.lines)}><Runs runs={props.runs.slice(0, end())} /></Text>
        </View>
        <View testID="marker" style={{ position: "absolute", left: 0, right: 0, top: 0, bottom: 0, pointerEvents: "none", opacity: ink.opacity }}>
          <Each of={boxes()} key={(_box, index) => strokeKey(index, colorScheme())}>
            {(box, index) => <Stroke box={box()} seed={index() + 1} after={before(index())} instant={hasEntered} />}
          </Each>
        </View>
      </If>
      <View selectable>
        <Text testID="marker-text" class={`${props.class} ${TEXT_SELECTION_CLASS}`} style={textSelectionStyle()} onTextLayout={(e) => all.set(e.lines)}><Runs runs={props.runs} /></Text>
      </View>
    </View>
  );
}
