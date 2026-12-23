import { createMotion, Easing, effect, reduceMotion, Text, untracked, View } from "nsh";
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

export function createDockMove(props: { view: () => string; lift: () => number }) {
  const motion = createMotion({ initial: { translateY: 0 } });
  let from = { view: "", lifted: false, lift: 0 };
  effect(() => {
    const view = props.view();
    const lifted = props.lift() > 0;
    const lift = untracked(props.lift);
    const before = from;
    from = { view, lifted, lift: lifted ? lift : before.lift };
    if (before.view !== view || before.lifted === lifted || reduceMotion()) {
      motion.reset();
      return;
    }
    const distance = lifted ? lift : -before.lift;
    void motion.play({ keyframes: { translateY: [distance, 0] }, duration: DOCK_MOVE_MS, easing: Easing.out(Easing.cubic) });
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
