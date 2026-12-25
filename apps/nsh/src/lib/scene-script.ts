import type { CairnMessage, CairnTodo, OarStreamRecord } from "../api/types";
import { type I18nKey, t } from "../i18n";
import { mentionToken } from "./mentions";

export const SCENE_BEATS_MS = {
  ask: 700,
  think: 1300,
  signups: 3000,
  calendar: 4100,
  feedback: 5000,
  looked: 5900,
  plan: 6200,
  sent: 7000,
  rest: 8200,
  further: 10_200,
  firstBack: 12_000,
  closing: 15_300,
  answer: 17_200,
  answered: 21_200,
  opened: 24_500,
} as const;

const B = SCENE_BEATS_MS;
const MINUTE = 60_000;
const ASKED_AGO = 8 * MINUTE;
const AWAY = 6 * MINUTE;
const SESSION = "scene-coordinator";
export const SCENE_OPENED_TASK = "signups";

interface SceneTask {
  id: string;
  title: I18nKey;
  project: "site" | "shop" | "trips" | "weekly";
  runtime: string;
  modelId: string;
  steps: readonly { from: number; words: I18nKey }[];
  sent?: number;
  back?: number;
  line?: I18nKey;
}

const TASKS: readonly SceneTask[] = [
  {
    id: "signups", title: "scene.task.signups", project: "site", runtime: "claude", modelId: "claude-opus-5-6", sent: B.sent, back: B.firstBack + 2700, line: "scene.task.signupsLine",
    steps: [{ from: B.sent, words: "scene.task.signupsStep1" }, { from: B.further, words: "scene.task.signupsStep2" }, { from: B.firstBack + 600, words: "scene.task.signupsStep3" }],
  },
  {
    id: "trip", title: "scene.task.trip", project: "trips", runtime: "codex", modelId: "gpt-5.4", sent: B.sent + 260, back: B.firstBack + 900, line: "scene.task.tripLine",
    steps: [{ from: B.sent, words: "scene.task.tripStep1" }, { from: B.further + 500, words: "scene.task.tripStep2" }],
  },
  {
    id: "feedback", title: "scene.task.feedback", project: "shop", runtime: "gemini", modelId: "gemini-3-pro", sent: B.sent + 520, back: B.firstBack, line: "scene.task.feedbackLine",
    steps: [{ from: B.sent, words: "scene.task.feedbackStep1" }, { from: B.further - 400, words: "scene.task.feedbackStep2" }],
  },
  {
    id: "weekly", title: "scene.task.weekly", project: "weekly", runtime: "opencode", modelId: "deepseek-v4.1-flash", sent: B.sent + 780, back: B.firstBack + 1800, line: "scene.task.weeklyLine",
    steps: [{ from: B.sent, words: "scene.task.weeklyStep1" }, { from: B.further + 900, words: "scene.task.weeklyStep2" }],
  },
];

const oarIdOf = (id: string) => `scene-${id}`;

const beatOrder = [...new Set([...Object.values(B), ...TASKS.flatMap((task) => [task.sent!, task.back!, ...task.steps.map((step) => step.from)])])].sort((a, b) => a - b);
export const SCENE_MOMENTS_MS: readonly number[] = beatOrder;

const storyTime = (start: number, ms: number) => start - ASKED_AGO + ms + (ms >= B.firstBack ? AWAY : 0);

export function sceneTodos(start: number, now: number): CairnTodo[] {
  const standing = (id: string, title: I18nKey, projectId: string, section: string, phase: string, runtime: string, modelId: string, ago: number): CairnTodo => ({
    id, title: t(title), projectId, section, phase, seqNum: 20, oarSessionId: oarIdOf(id), lastRunAt: start - ago, execution: { runtime, modelId },
  });
  const started = TASKS.filter((task) => now >= task.sent!).map((task): CairnTodo => {
    const back = now >= task.back!;
    return {
      ...standing(task.id, task.title, task.project, back ? "resolved" : "working", back ? "done" : "running", task.runtime, task.modelId, 0),
      lastRunAt: storyTime(start, back ? task.back! : task.sent!),
      hasChanges: back && task.id === SCENE_OPENED_TASK,
    };
  });
  return [
    standing("checkout", "scene.task.checkout", "shop", "needs_input", "waiting", "claude", "claude-sonnet-5-5", 14 * MINUTE),
    standing("images", "scene.task.images", "site", "working", "running", "codex", "gpt-5.4", 9 * MINUTE),
    ...started.reverse(),
    standing("notes", "scene.task.notes", "shop", "resolved", "done", "claude", "claude-sonnet-5-5", 95 * MINUTE),
    standing("search", "scene.task.search", "shop", "resolved", "done", "gemini", "gemini-3-pro", 190 * MINUTE),
  ];
}

export function sceneSteps(now: number): Record<string, string> {
  const steps = Object.fromEntries(
    TASKS.map((task) => [oarIdOf(task.id), t((task.steps.findLast((step) => now >= step.from) ?? task.steps[0]!).words)]),
  );
  return { ...steps, [oarIdOf("images")]: t("scene.task.imagesStep") };
}

const PHONE = [64, 58, 61, 66, 31, 24, 22];
const DESKTOP = [48, 44, 46, 50, 49, 47, 51];

export function sceneAnswer(): string {
  const words = (key: I18nKey) => JSON.stringify(t(key));
  const data = t("scene.answer.days").split("|").map((day, at) => ({ day, [t("scene.answer.phone")]: PHONE[at], [t("scene.answer.desktop")]: DESKTOP[at] }));
  const stops = t("scene.answer.stops").split("|");
  const stop = (at: number) => `<Stat label=${JSON.stringify(stops[at])} value=${JSON.stringify(stops[at + 1])} detail=${JSON.stringify(stops[at + 2])} />`;
  const chip = (id: string, title: I18nKey) => mentionToken({ kind: "todo", id, label: t(title) });
  return [
    t("scene.answer.lead", {
      signups: chip("signups", "scene.task.signups"),
      trip: chip("trip", "scene.task.trip"),
    }),
    `<LineChart title=${words("scene.answer.chart")} x="day" y={[${words("scene.answer.phone")}, ${words("scene.answer.desktop")}]} data={${JSON.stringify(data)}} />`,
    `<Card title=${words("scene.answer.trip")}><Row justify="between">${stop(0)}${stop(3)}${stop(6)}</Row></Card>`,
    t("scene.answer.rest", {
      feedback: chip("feedback", "scene.task.feedback"),
      weekly: chip("weekly", "scene.task.weekly"),
    }),
  ].join("\n\n");
}

const said = (id: string, role: string, content: unknown, createdAt: number): CairnMessage => ({ id, role, content, createdAt });

export function sceneMessages(start: number, now: number, withEarlier: boolean): CairnMessage[] {
  const at = (ms: number) => storyTime(start, ms);
  const earlier = withEarlier
    ? [
        said("scene-earlier-ask", "user", t("scene.earlierAsk"), start - 42 * MINUTE),
        said("scene-earlier-reply", "assistant", t("scene.earlierReply"), start - 41 * MINUTE),
      ]
    : [];
  const timed: [number, () => CairnMessage][] = [
    [B.ask, () => said("scene-ask", "user", t("scene.ask"), at(B.ask))],
    [B.think + 200, () => said("scene-look", "assistant", t("scene.look"), at(B.signups - 200))],
    [B.plan, () => said("scene-plan", "assistant", t("scene.plan"), at(B.plan))],
    ...TASKS.map((task): [number, () => CairnMessage] => [
      task.sent!,
      () =>
        said(`scene-sent-${task.id}`, "assistant", {
          kind: "toolcall",
          call: { id: `sent-${task.id}`, name: "dispatch_task", arguments: { title: t(task.title) }, result: { id: task.id }, startedAt: at(task.sent! - 100), endedAt: at(task.sent!) },
        }, at(task.sent!)),
    ]),
    ...[...TASKS]
      .sort((a, b) => a.back! - b.back!)
      .map((task, index): [number, () => CairnMessage] => [
        task.back!,
        () => said(`scene-back-${task.id}`, "system", { kind: "thread-report", todoId: task.id, phase: "done", seqNum: index + 1, title: t(task.title), line: t(task.line!) }, at(task.back!)),
      ]),
    [B.answered, () => said("scene-answer", "assistant", sceneAnswer(), at(B.answer))],
  ];
  return [...earlier, ...timed.filter(([from]) => now >= from).map(([, message]) => message())];
}

type Entry = [ms: number, kind: OarStreamRecord["kind"], payload: Record<string, unknown>];

const recordsUpTo = (sessionId: string, entries: Entry[], now: number, at: (ms: number) => number): OarStreamRecord[] =>
  entries.flatMap(([ms, kind, payload], index) => (now >= ms ? [{ sessionId, runEpoch: 1, oarSeq: index + 1, globalSeq: index + 1, at: at(ms), kind, payload }] : []));

const thought = (words: I18nKey) => ({ content: { kind: "text", text: t(words) } });

const command = (from: number, to: number, id: string, words: I18nKey, line: string, output: string): Entry[] => [
  [from, "tool", { callId: id, stage: "started", tool: "bash", input: { command: line, description: t(words) } }],
  [to, "tool", { callId: id, stage: "ended", tool: "bash", output, result: "ok", exitCode: 0 }],
];

export function sceneRecords(start: number, now: number): OarStreamRecord[] {
  const entries: Entry[] = [
    [B.ask, "user", { text: t("scene.ask") }],
    [B.think, "thinking", thought("scene.think")],
    [B.signups - 200, "assistant", { text: t("scene.look") }],
    ...command(B.signups, B.calendar, "signups", "scene.readSignups", "cairn data signups --days 14", "318"),
    ...command(B.calendar, B.feedback, "calendar", "scene.readCalendar", "cairn calendar --day friday", "1"),
    ...command(B.feedback, B.looked, "feedback", "scene.readFeedback", "cairn feedback --last-week --count", "86"),
    [B.plan, "assistant", { text: t("scene.plan") }],
    [B.rest, "lifecycle", { event: "turn_ended", status: "completed" }],
    [B.closing, "user", { text: "[task reports]" }],
    [B.closing, "thinking", thought("scene.thinkBack")],
    [B.answer, "assistant", { text: sceneAnswer() }],
    [B.answered, "lifecycle", { event: "turn_ended", status: "completed" }],
  ];
  return recordsUpTo(SESSION, entries, now, (ms) => storyTime(start, ms));
}

export function sceneTaskRecords(start: number): OarStreamRecord[] {
  const second = 1000;
  const entries: Entry[] = [
    [0, "user", { text: t("scene.task.signups") }],
    [2 * second, "thinking", thought("scene.work.think")],
    ...command(9 * second, 31 * second, "compare", "scene.work.compare", "git diff v2.3..v2.4 -- src/signup", "banner.css | 6 +++---"),
    ...command(40 * second, 95 * second, "phone", "scene.work.phone", "pnpm preview --device iphone", "ok"),
    [118 * second, "tool", { callId: "edit", stage: "started", tool: "edit", input: { path: "src/signup/banner.css", old_string: "bottom: 0;", new_string: "top: 0;" } }],
    [119 * second, "tool", { callId: "edit", stage: "ended", tool: "edit", output: "ok", result: "ok" }],
    ...command(121 * second, 164 * second, "test", "scene.work.test", "pnpm test signup", "48 passed"),
    [170 * second, "assistant", { text: t("scene.work.reply") }],
    [171 * second, "lifecycle", { event: "turn_ended", status: "completed" }],
  ];
  const began = storyTime(start, B.sent);
  return recordsUpTo(oarIdOf(SCENE_OPENED_TASK), entries, Number.POSITIVE_INFINITY, (ms) => began + ms);
}

export const sceneRunning = (now: number) => (now >= B.ask && now < B.rest) || (now >= B.closing && now < B.answered);
