import { batch, cleanup, computed, createMotion, Easing, effect, type JSX, reduceMotion, signal, View } from "nsh";
import type { CairnMessage } from "../../api/types";
import { t } from "../../i18n";
import { extractMessageText, isSubstantiveAssistantReply } from "../../lib/format";
import { placeReportedTasks } from "../../lib/reported-tasks";
import { SCENE_BEATS_MS, SCENE_MOMENTS_MS, sceneAnswer, sceneMessages, sceneRecords, sceneRunning, sceneSteps, sceneTodos } from "../../lib/scene-script";
import { placeStartedTasks } from "../../lib/started-tasks";
import { interleaveCoordinatorWork, projectConversationTimeline, visibleReply } from "../../lib/work-trace";
import { taskSteps } from "../../store/app-store";
import { ELEVATION } from "../../ui/surface-tokens";
import { AssistantReply, CoordinatorWork, LiveReply } from "../conversation/ConversationMessageParts";
import { UserBubble } from "../conversation/MessageAttachments";
import { ReportedTaskGroup } from "../tasks/ReportedTaskGroup";
import { TaskGroup } from "../tasks/TaskGroup";

const SCENE = { width: 560, height: 436, least: 160, pad: 20 } as const;
const WRITE_TICK_MS = 70;

export function createScenePlay(options: { withEarlier: boolean; againAfterMs?: number; paused?: () => boolean }) {
  const last = SCENE_MOMENTS_MS.at(-1)!;
  const now = signal(0);
  const written = signal(0);
  const start = signal(Date.now());
  const round = signal(0);
  const answer = sceneAnswer();
  let played = 0;
  let playing = 0;
  effect(() => {
    round();
    batch(() => {
      start.set(Date.now());
      written.set(0);
      now.set(reduceMotion() ? last : 0);
    });
  });
  effect(() => {
    if (playing !== round()) {
      playing = round();
      played = 0;
    }
    if (reduceMotion() || options.paused?.()) return;
    const { answer: from, answered: to } = SCENE_BEATS_MS;
    const since = Date.now() - played;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const at = (ms: number, run: () => void) => {
      if (ms > played) timers.push(setTimeout(run, ms - played));
    };
    for (const ms of SCENE_MOMENTS_MS) at(ms, () => now.set(ms));
    for (let ms = WRITE_TICK_MS; ms < to - from - 200; ms += WRITE_TICK_MS)
      at(from + ms, () => written.set(Math.ceil((answer.length * ms) / (to - from - 200))));
    if (options.againAfterMs !== undefined) at(last + options.againAfterMs, () => round.update((n) => n + 1));
    cleanup(() => {
      timers.forEach(clearTimeout);
      played = Date.now() - since;
    });
  });
  effect(() => {
    const steps = sceneSteps(now());
    taskSteps.update((all) => ({ ...all, ...steps }));
  });
  return {
    round,
    start,
    now,
    messages: computed(() => sceneMessages(start(), now(), options.withEarlier)),
    records: computed(() => sceneRecords(start(), now())),
    todos: computed(() => sceneTodos(start(), now())),
    running: () => sceneRunning(now()),
    writing: () => (now() >= SCENE_BEATS_MS.answer && now() < SCENE_BEATS_MS.answered ? answer.slice(0, written()) : ""),
  };
}

export type ScenePlay = ReturnType<typeof createScenePlay>;

function Arrives(props: { class?: string; children: JSX.Element }) {
  const motion = createMotion({ initial: { opacity: 0, translateY: 8 } });
  void motion.play({
    duration: reduceMotion() ? 0 : 320,
    easing: Easing.out(Easing.cubic),
    keyframes: { opacity: [0, 1], translateY: [8, 0] },
  });
  return (
    <View class={props.class} style={motion.style}>
      {props.children}
    </View>
  );
}

function SceneTalk(props: { play: ScenePlay; room: number }) {
  const { messages, records, todos, running, writing } = props.play;
  const scrolled = createMotion({ initial: { translateY: 0 } });
  const content = signal(0);
  let offset = 0;
  effect(() => {
    const next = Math.min(0, props.room - content());
    if (next === offset) return;
    void scrolled.play({ keyframes: { translateY: [offset, next] }, duration: reduceMotion() ? 0 : 420, easing: Easing.out(Easing.cubic) });
    offset = next;
  });
  const work = computed(() => projectConversationTimeline({ mode: "coordinator", messages: messages(), records: records(), running: running() }));
  const started = computed(() => placeStartedTasks(messages(), todos(), work().folded));
  const reports = computed(() =>
    placeReportedTasks(messages(), work().folded, (m) => isSubstantiveAssistantReply(m, extractMessageText(visibleReply(m.content)))),
  );
  const rows = computed(() =>
    messages().filter((m) => !work().folded.has(m.id) && !started().calls.has(m.id) && !reports().ids.has(m.id)),
  );
  const timelineRows = computed(() => interleaveCoordinatorWork(rows(), work().before, work().trailing));
  const words = (m: CairnMessage) => extractMessageText(visibleReply(m.content));

  return (
    <View style={scrolled.style}>
      <View class="gap-4" onLayout={(e) => content.set(e.bounds.size.height)}>
        <Each of={timelineRows()} key={(row) => row.key}>
          {(row) => (
            <View class="gap-4">
              <If when={row().kind === "work" ? (row() as { kind: "work"; work: ReturnType<typeof work>["before"] extends Map<string, infer W> ? W : never }).work : null}>
                {(placed) => <CoordinatorWork work={placed()} />}
              </If>
              <If when={row().kind === "message" ? (row() as { kind: "message"; msg: CairnMessage }).msg : null}>
                {(m) => (
                  <>
                    <If when={started().before.get(m().id)}>{(tasks) => <TaskGroup tasks={tasks()} />}</If>
                    <If when={reports().standaloneBefore.get(m().id)}>{(back) => <Arrives><ReportedTaskGroup reports={back()} todos={todos()} /></Arrives>}</If>
                    <If when={m().role === "user"}><Arrives class="items-end"><UserBubble text={extractMessageText(m().content)} /></Arrives></If>
                    <If when={m().role === "assistant"}>
                      <AssistantReply
                        text={words(m())}
                        msgId={m().id}
                        leadsOn
                        reports={reports().forReply.get(m().id)}
                        todos={todos()}
                      />
                    </If>
                  </>
                )}
              </If>
            </View>
          )}
        </Each>
        <If when={started().trailing.length > 0}><Arrives><TaskGroup tasks={started().trailing} /></Arrives></If>
        <If when={reports().trailing.length > 0}><Arrives><ReportedTaskGroup reports={reports().trailing} todos={todos()} /></Arrives></If>
        <If when={writing()}>{(text) => <LiveReply text={text()} />}</If>
      </View>
    </View>
  );
}

export function WelcomeScene() {
  const play = createScenePlay({ withEarlier: false });
  const box = signal<number>(SCENE.height);
  return (
    <View
      testID="welcome-scene"
      accessibilityLabel={t("scene.label")}
      onLayout={(e) => box.set(e.bounds.size.height)}
      class={`w-full shrink overflow-hidden rounded-2xl border-[0.5px] border-foreground/[0.12] bg-background ${ELEVATION.card}`}
      style={{ maxWidth: SCENE.width, height: SCENE.height, minHeight: SCENE.least, padding: SCENE.pad, borderCurve: "continuous", pointerEvents: "none" }}
    >
      <SceneTalk play={play} room={box() - 2 * SCENE.pad} />
    </View>
  );
}
