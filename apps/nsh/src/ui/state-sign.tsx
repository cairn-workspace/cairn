import { Canvas, type CanvasRenderingContext2D, cleanup, effect, Path2D, reduceMotion, signal, untracked, View } from "nsh";
import { isCompletedSidebarTodo } from "../../../../packages/shared/src/ui-tokens/sidebar-task-tree";
import type { CairnTodo } from "../api/types";
import type { ThreadReportPhase } from "../lib/reported-tasks";
import { mergeState, resultReady, taskTone } from "../lib/task-standing";
import { motionActive } from "./app-focus";
import { type BrandToneKey, resolveToneColor } from "./icons";

const DASHES = 8;
const RADIUS = 5.4;
const DASH_SHARE = 0.6;
const GLYPH_SCALE = RADIUS / 6.25;
const SETTLE_MS = 200;
const TURN_MS = 6000;
const STEP_ANGLE = (Math.PI * 2) / DASHES;

const MARK_PATHS = {
  "check-circle": new Path2D("M5.4 8.3 7.54 10.43 10.72 6.26"),
  "x-circle": new Path2D("M10.25 5.75 8 8m0 0-2.25 2.25M8 8 5.75 5.75M8 8l2.25 2.25"),
  "minus-circle": new Path2D("M10.75 8h-5.5"),
  help: new Path2D("M6.5 6.25c0-.966.784-1.75 1.75-1.75.966 0 1.75.784 1.75 1.75v.125c0 1.036-.84 1.875-1.875 1.875H8V9M8 11.25h.01"),
  "git-merge": new Path2D("M6.25 5.25v5.5M9.75 10.75V8.5a2 2 0 0 0-2-2H6.25M9.75 5.25h.01"),
} as const;

export type SignState = "turning" | "still" | keyof typeof MARK_PATHS;

const isRing = (state: SignState): state is "turning" | "still" => state === "turning" || state === "still";

export function settling(elapsed: number): number {
  const left = 1 - Math.min(1, Math.max(0, elapsed / SETTLE_MS));
  return 1 - left ** 3;
}

/** Every sign has one ring and one stroke; only a muted outcome is drawn lighter. */
export function drawSign(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  state: SignState,
  tone: BrandToneKey,
  s: number,
): void {
  const ink = resolveToneColor(tone);
  const fade = tone === "muted" && !isRing(state) ? 1 - 0.25 * s : 1;

  cx.save();
  cx.scale(size.width / 16, size.height / 16);
  cx.strokeStyle = ink;
  cx.lineJoin = "round";
  cx.lineCap = "butt";
  cx.lineWidth = 1.3;
  cx.globalAlpha = fade;

  if (s < 1) {
    const sweep = STEP_ANGLE * (DASH_SHARE + (1 - DASH_SHARE) * s);
    for (let i = 0; i < DASHES; i += 1) {
      const start = i * STEP_ANGLE;
      cx.beginPath();
      cx.arc(8, 8, RADIUS, start, start + sweep);
      cx.stroke();
    }
  } else {
    cx.beginPath();
    cx.arc(8, 8, RADIUS, 0, Math.PI * 2);
    cx.stroke();
  }

  if (!isRing(state)) {
    cx.save();
    cx.translate(8, 8);
    cx.scale(GLYPH_SCALE, GLYPH_SCALE);
    cx.translate(-8, -8);
    cx.globalAlpha = fade * s;
    cx.lineCap = "round";
    cx.lineWidth = 1.5;
    cx.stroke(MARK_PATHS[state]);
    cx.restore();
  }

  cx.restore();
}

export function StateSign(props: { state: SignState; tone: BrandToneKey }) {
  const settled = signal(isRing(untracked(() => props.state)) ? 0 : 1);
  effect(() => {
    if (isRing(props.state)) {
      if (untracked(settled) !== 0) {
        queueMicrotask(() => {
          if (isRing(untracked(() => props.state))) settled.set(0);
        });
      }
      return;
    }
    if (untracked(settled) === 1) return;
    if (reduceMotion()) {
      queueMicrotask(() => {
        if (!isRing(untracked(() => props.state))) settled.set(1);
      });
      return;
    }
    const began = Date.now();
    let frame: number | undefined;
    const step = () => {
      const now = settling(Date.now() - began);
      settled.set(now);
      if (now < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    cleanup(() => cancelAnimationFrame(frame));
  });

  const draw = (cx: CanvasRenderingContext2D, size: { width: number; height: number }) =>
    drawSign(cx, size, props.state, props.tone, settled());

  return (
    <View
      testID={isRing(props.state) ? `task-ring-${props.state}` : `task-${props.state}`}
      style={{
        width: 16,
        height: 16,
        animationName: props.state === "turning" && motionActive() ? "spin" : "none",
        animationDuration: `${TURN_MS}ms`,
        animationTimingFunction: "linear",
        animationIterationCount: "infinite",
      }}
    >
      <Canvas style={{ width: 16, height: 16 }} draw={draw} />
    </View>
  );
}

export function signOf(todo: CairnTodo): { state: SignState; tone: BrandToneKey } {
  if (isCompletedSidebarTodo(todo)) return { state: "check-circle", tone: "muted" };
  const tone = taskTone(todo);
  if (todo.waitingOn || todo.quotaWait) return { state: "still", tone: "muted" };
  if (todo.mergeConflict?.state === "stuck") return { state: "x-circle", tone: "error" };
  if (tone === "running" || mergeState(todo) === "shipping") return { state: "turning", tone: "muted" };
  if (resultReady(todo)) return { state: "check-circle", tone: "waiting" };
  if (tone === "waiting") {
    return { state: todo.phase === "waiting_merge" ? "git-merge" : "help", tone };
  }
  if (tone === "error") return { state: "x-circle", tone };
  if (todo.phase === "queued" && todo.section !== "up_next") return { state: "turning", tone: "muted" };
  if (todo.phase === "todo" || todo.phase === "queued") return { state: "still", tone: "muted" };
  return { state: "minus-circle", tone: "muted" };
}

export function reportSign(phase: ThreadReportPhase): { state: SignState; tone: BrandToneKey } {
  if (phase === "failed") return { state: "x-circle", tone: "error" };
  if (phase === "needs-you") return { state: "help", tone: "waiting" };
  if (phase === "review") return { state: "check-circle", tone: "waiting" };
  if (phase === "working") return { state: "turning", tone: "muted" };
  return { state: "check-circle", tone: "muted" };
}

export function TaskSign(props: { todo?: CairnTodo; phase?: ThreadReportPhase }) {
  const sign = () =>
    props.todo
      ? signOf(props.todo)
      : props.phase
        ? reportSign(props.phase)
        : ({ state: "minus-circle", tone: "muted" } as const);
  return <StateSign state={sign().state} tone={sign().tone} />;
}
