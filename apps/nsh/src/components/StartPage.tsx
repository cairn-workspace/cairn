import { createMotion, Easing, effect, reduceMotion, Text, View } from "nsh";
import { Button } from "nsh/base";
import { phrase } from "../lib/phrase";
import type { StartSuggestion } from "../lib/start-suggestions";
import { withLatinSpaces } from "../lib/task-standing";
import { Icon } from "../ui/icons";
import { FILL } from "../ui/surface-tokens";

const HEADING_GAP = 14;
const DOCK_MOVE_MS = 260;

export function startLift(paneHeight: number, dockHeight: number): number {
  return Math.max(0, Math.round((paneHeight - dockHeight) / 2));
}

interface DockState {
  view: string;
  lifted: boolean;
}

export function dockStep(before: DockState, now: DockState): "slide" | "settle" | "keep" {
  if (before.view !== now.view) return "settle";
  if (before.lifted === now.lifted) return "keep";
  return now.lifted ? "settle" : "slide";
}

export function createDockMove(props: { view: () => string; lift: () => number }) {
  const motion = createMotion({ initial: { translateY: 0 } });
  let from = { view: "", lifted: false, lift: 0 };
  effect(() => {
    const lift = props.lift();
    const now = { view: props.view(), lifted: lift > 0, lift };
    const before = from;
    from = now.lifted ? now : { ...now, lift: before.lift };
    const step = dockStep(before, now);
    if (step === "keep") return;
    if (step === "settle" || reduceMotion()) motion.reset();
    else void motion.play({ keyframes: { translateY: [-before.lift, 0] }, duration: DOCK_MOVE_MS, easing: Easing.out(Easing.cubic) });
  });
  return motion;
}

export function StartPage(props: {
  projectName: string | null;
  lift: number;
  dockHeight: number;
  suggestions: readonly StartSuggestion[];
  onPick: (suggestion: StartSuggestion) => void;
}) {
  return (
    <View testID="start-page" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "box-none" }}>
      <Text
        class="px-10 text-center text-[28px] font-medium tracking-tight leading-[35px] text-foreground"
        style={{ position: "absolute", left: 0, right: 0, bottom: props.lift + props.dockHeight + HEADING_GAP, numberOfLines: 2 }}
      >
        {props.projectName === null ? "你好，今天想推进什么？" : phrase`准备处理 ${props.projectName}`}
      </Text>
      <View class="items-center px-10" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: props.lift, pointerEvents: "box-none" }}>
        <View class="items-center gap-0.5 pt-1">
          <Each of={props.suggestions} key={(s) => s.id}>
            {(s) => (
              <Button
                testID={`start-suggestion-${s().id}`}
                onPress={() => props.onPick(s())}
                style={{ borderCurve: "continuous" }}
                class={`h-8 max-w-[480px] flex-row items-center gap-2 rounded-[10px] px-2.5 active:bg-foreground/[0.14] ${FILL.idle}`}
              >
                <Icon name={s().icon} size={16} tone="muted" />
                <Text class="min-w-0 shrink text-[13.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {withLatinSpaces(s().label)}
                </Text>
              </Button>
            )}
          </Each>
        </View>
      </View>
    </View>
  );
}
