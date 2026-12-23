import { createMotion, Easing, effect, reduceMotion, Text, untracked, View } from "nsh";
import { MacButton } from "../ui/primitives";
import { phrase } from "../lib/phrase";

const HEADING_GAP = 14;
const DOCK_MOVE_MS = 260;

const PROMPTS = {
  coordinator: ["梳理今日待办", "检查在线执行机状态", "总结最近任务进展"],
  project: ["看看最近的改动", "列出没做完的任务", "跑一遍测试"],
};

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

export function StartPage(props: { projectName: string | null; lift: number; dockHeight: number; onPrompt: (text: string) => void }) {
  const prompts = () => (props.projectName === null ? PROMPTS.coordinator : PROMPTS.project);
  return (
    <View testID="start-page" style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "box-none" }}>
      <Text
        class="px-10 text-center text-[28px] font-medium tracking-tight leading-[35px] text-foreground"
        style={{ position: "absolute", left: 0, right: 0, bottom: props.lift + props.dockHeight + HEADING_GAP, numberOfLines: 2 }}
      >
        {props.projectName === null ? "你好，今天想推进什么？" : phrase`准备处理 ${props.projectName}`}
      </Text>
      <View class="items-center px-10" style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: props.lift, pointerEvents: "box-none" }}>
        <View class="flex-row flex-wrap justify-center gap-2 pt-1">
          <Each of={prompts()}>{(prompt) => <MacButton label={prompt()} onPress={() => props.onPrompt(prompt())} />}</Each>
        </View>
      </View>
    </View>
  );
}
