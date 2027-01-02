import fc from "fast-check";
import { type App, test } from "nsh/test";
import { FEATURES } from "./map";
import { visit } from "./walk";

/** A conversation with its own composer: the Coordinator in the main area, a worker's task in the panel. */
interface Place {
  composer: string;
  reply: string;
  own: string;
  answer: string;
}

const COORDINATOR: Place = {
  composer: "composer-input",
  reply: "conversation-pane >> text:Safari 的问题找到了，已经分给助手去修。",
  own: "conversation-pane >> text:昨晚的测试怎么样？",
  answer: "selection-comment-input",
};
const TASK = "task-thread-tab-t-merge";
const WORKER: Place = {
  composer: `${TASK} >> task-thread-composer-input`,
  reply: `${TASK} >> text:Safari 的问题找到了，已经分给助手去修。`,
  own: `${TASK} >> text:Safari 里登录按钮点不动`,
  answer: "task-thread-selection-comment-input",
};
const PLACES = { coordinator: COORDINATOR, worker: WORKER } as const;
const MODELS = [
  { id: "claude-sonnet-5-5", name: "Sonnet 5.5" },
  { id: "claude-opus-5-6", name: "Opus 5.6" },
] as const;
type Where = keyof typeof PLACES;

/** What a person expects to find again after every step. */
interface Expected {
  draft: Record<Where, string>;
}

interface Action {
  name: string;
  /** Whether a person could do this on the present screen. */
  can: (app: App) => boolean;
  run: (app: App, expected: Expected) => Promise<void>;
}

const OPEN_LAYERS = [
  "composer-plus-popover",
  "model-picker-popover",
  "task-model-picker-popover",
  "find-bar",
  "settings-window",
  "model-picker-search",
  COORDINATOR.answer,
  WORKER.answer,
];
const covered = (app: App) => app.windowIds().length > 1 || app.menu() !== null || OPEN_LAYERS.some((id) => app.shows(id));
const clear = (app: App) => !covered(app);

const inReach = (app: App, id: string) => app.shows(id) && app.enabled(id) && app.layout(id)?.hidden === false;

const button = (name: string, id: string): Action => ({
  name,
  can: (app) => clear(app) && inReach(app, id),
  run: (app) => app.press(id),
});

/** Presses, unless something lies over the place, as it then does for the owner. */
const pressed = (app: App, target: string): Promise<boolean> =>
  app.press(target).then(
    () => true,
    (error: Error) => {
      if (error.message.includes("is covered")) return false;
      throw error;
    },
  );

const conversationActions = (where: Where): Action[] => {
  const place = PLACES[where];
  const free = (app: App) => clear(app) && app.shows(place.composer);
  const answer = (name: string, words: string): Action => ({
    name: `${where}: ${name}`,
    can: (app) => free(app) && app.shows(words),
    run: async (app) => {
      await app.drag(words, { x: -290 });
      await app.waitFor(place.answer);
      await app.keyboard.press("q");
      await app.waitUntil(() => app.value(place.answer)?.endsWith("q") ?? false);
      await app.keyboard.press("Escape");
      await app.waitUntil(() => !app.shows(place.answer));
    },
  });
  return [
    {
      name: `${where}: write`,
      can: free,
      run: async (app, expected) => {
        expected.draft[where] += "字";
        await app.type(place.composer, "字");
      },
    },
    answer("select words of a reply and write about them", place.reply),
    answer("select one's own words and write about them", place.own),
    {
      name: `${where}: select words, then press the composer`,
      can: (app) => free(app) && app.shows(place.reply),
      run: async (app) => {
        await app.drag(place.reply, { x: -290 });
        await app.waitFor(place.answer);
        // In a low window the box can lie over the composer; then only Escape is left.
        if (!(await pressed(app, place.composer))) await app.keyboard.press("Escape");
        await app.waitUntil(() => !app.shows(place.answer));
      },
    },
  ];
};

const openAndClose = (name: string, trigger: string, layer: string): Action => ({
  name,
  can: (app) => clear(app) && app.shows(trigger),
  run: async (app) => {
    await app.press(trigger);
    await app.waitFor(layer);
    await app.keyboard.press("Escape");
    await app.waitUntil(() => !app.shows(layer));
  },
});

const ACTIONS: readonly Action[] = [
  ...conversationActions("coordinator"),
  ...conversationActions("worker"),
  {
    ...button("open the worker's task", "started-task-t-merge"),
    // The card can be scrolled under the title bar; then nobody presses it.
    run: async (app) => void (await pressed(app, "started-task-t-merge")),
  },
  button("open another task", "worker-row-t-run"),
  button("return to the worker's tab", "right-task-tab-t-merge"),
  button("show or hide the right panel", "right-toggle-btn"),
  button("show or hide the sidebar", "sidebar-collapse-btn"),
  button("fold a project", "project-fold-p1"),
  button("go to the Coordinator", "nav-coordinator"),
  {
    name: "answer box open, then go to another project and back",
    can: (app) => clear(app) && app.shows(COORDINATOR.reply) && inReach(app, "project-open-p3"),
    run: async (app) => {
      await app.drag(COORDINATOR.reply, { x: -290 });
      await app.waitFor(COORDINATOR.answer);
      await app.press("project-open-p3");
      await app.waitFor("start-page");
      if (app.shows(COORDINATOR.answer)) throw new Error("the reply box stays open over another conversation");
      if (app.value(COORDINATOR.composer)) throw new Error("another conversation shows this one's draft");
      await app.press("nav-coordinator");
      await app.waitFor(COORDINATOR.reply);
    },
  },
  {
    name: "choose a model and an effort",
    can: (app) => clear(app) && inReach(app, "model-picker-trigger"),
    run: async (app) => {
      await app.press("model-picker-trigger");
      await app.waitFor("model-picker-search");
      const other = MODELS.find((id) => !app.texts("model-picker-trigger").join(" ").includes(id.name))!;
      await app.press(`model-option-${other.id}`);
      await app.press("effort-option-low");
      const height = app.layout("composer-bar")!.height;
      await app.press("effort-option-high");
      if (app.layout("composer-bar")?.height !== height) throw new Error("the composer changes its height with the effort");
      await app.keyboard.press("Escape");
      await app.waitUntil(() => !app.shows("model-picker-search"));
    },
  },
  {
    name: "settings and back",
    can: clear,
    run: async (app) => {
      await app.keyboard.press("mod+,");
      await app.waitFor("settings-window");
      await app.window("settings").pressClose();
      await app.waitUntil(() => !app.shows("settings-window"));
    },
  },
  openAndClose("open and close the + menu", "composer-plus-btn", "composer-plus-popover"),
  {
    name: "find in the conversation",
    can: clear,
    run: async (app) => {
      await app.keyboard.press("mod+f");
      await app.waitFor("find-input");
      await app.type("find-input", "Safari");
      await app.keyboard.press("Escape");
      await app.waitUntil(() => !app.shows("find-input"));
    },
  },
  { name: "switch to dark", can: clear, run: (app) => app.setColorScheme("dark") },
  { name: "switch to light", can: clear, run: (app) => app.setColorScheme("light") },
  { name: "make the window narrow", can: clear, run: (app) => app.setViewport(1000, 660) },
  { name: "make the window wide", can: clear, run: (app) => app.setViewport(1440, 900) },
];

/** Nobody presses twice within this time, in ms. */
const HUMAN_PAUSE = 120;

/** What is wrong on the present screen, in words, or null. */
function wrong(app: App, expected: Expected): string | null {
  for (const where of ["coordinator", "worker"] as const) {
    const { composer } = PLACES[where];
    if (where === "worker" && !app.shows(TASK)) continue;
    const box = app.layout(composer);
    if (!app.shows(composer) || !box) return `the composer of the ${where} is gone`;
    if (box.width < 80 || box.height < 16) return `the composer of the ${where} is ${box.width} × ${box.height}`;
    const text = app.value(composer) ?? "";
    if (text !== expected.draft[where]) return `the draft of the ${where} is ${JSON.stringify(text)}, not ${JSON.stringify(expected.draft[where])}`;
  }
  return null;
}

/** Takes the steps one after the other, skips those the screen does not offer, and looks after each. */
/** Keeps drafts and the chosen model as the server does. */
function rememberingServer(): NonNullable<Parameters<typeof visit>[1]>["network"] {
  const drafts = new Map<string, { content: string; updatedAt: number | null }>();
  const scopeOf = (url: string) => url.split("/drafts/")[1]!.split("?")[0]!;
  let clock = 1;
  let choice: unknown = null;
  return {
    "GET *api/teams/team-demo/drafts/*": (request) => ({
      status: 200,
      body: drafts.get(scopeOf(request.url)) ?? { content: "", updatedAt: null },
    }),
    "PUT *api/teams/team-demo/drafts/*": (request) => {
      const { content } = JSON.parse(String(request.body)) as { content: string };
      clock += 1;
      drafts.set(scopeOf(request.url), { content, updatedAt: clock });
      return { status: 200, body: { content, updatedAt: clock } };
    },
    "PUT *api/teams/team-demo/chief/threads/*/model": (request) => {
      choice = JSON.parse(String(request.body));
      return { status: 200, body: { ok: true } };
    },
    "GET *api/teams/team-demo/chief/threads/*": () => ({ status: 200, body: { conversationModel: { choice } } }),
  };
}

async function walk(steps: readonly Action[]): Promise<void> {
  const errors: string[] = [];
  const report = console.error;
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  const app = await visit(FEATURES.find((feature) => feature.id === "coordinator")!, { network: rememberingServer() });
  const expected: Expected = { draft: { coordinator: "", worker: "" } };
  const taken: string[] = [];
  try {
    for (const step of steps) {
      if (!step.can(app)) continue;
      taken.push(step.name);
      await app.wait(HUMAN_PAUSE);
      await app.waitUntil(() => !app.shows("toast-banner"), { timeout: 12_000 });
      let problem: string | null = null;
      try {
        await step.run(app, expected);
        await app.waitUntil(() => wrong(app, expected) === null, { timeout: 1500 }).catch(() => undefined);
        problem = wrong(app, expected) ?? (errors.length > 0 ? `console.error: ${errors[0]}` : null);
      } catch (error) {
        problem = String(error instanceof Error ? error.message : error).split("; on screen")[0]!;
      }
      if (problem) throw new Error(`${problem}\nafter:\n${taken.map((name, i) => `  ${i + 1}. ${name}`).join("\n")}`);
    }
  } finally {
    console.error = report;
    app.dispose();
  }
}

const TIME_TO_REDUCE = 100_000;

/** Leaves out steps for as long as the same thing still goes wrong, so that the report is short. */
async function reduced(steps: readonly Action[], first: Error): Promise<Error> {
  const until = Date.now() + TIME_TO_REDUCE;
  const problem = first.message.split("\n")[0];
  let shortest = steps;
  let error = first;
  for (let size = Math.ceil(steps.length / 2); size >= 1; size = size === 1 ? 0 : Math.ceil(size / 2)) {
    for (let at = 0; at < shortest.length && Date.now() < until; ) {
      const fewer = [...shortest.slice(0, at), ...shortest.slice(at + size)];
      const again = await walk(fewer).then(() => null, (reason: Error) => reason);
      if (again?.message.split("\n")[0] === problem) {
        shortest = fewer;
        error = again!;
      } else {
        at += size;
      }
    }
  }
  return error;
}

/** Declares one test for each walk. The same seed always gives the same steps. */
export function declareWalks({ seed, walks, steps, reduce = false }: { seed: number; walks: number; steps: number; reduce?: boolean }): void {
  const orders = fc.array(fc.constantFrom(...ACTIONS), { minLength: steps, maxLength: steps });
  for (let one = seed; one < seed + walks; one += 1) {
    test(
      `walk ${one}: everyday actions in any order keep the composer, the draft and the reply box`,
      async () => {
        const order = fc.sample(orders, { seed: one, numRuns: 1 })[0]!;
        try {
          await walk(order);
        } catch (error) {
          throw reduce ? await reduced(order, error as Error) : error;
        }
      },
      reduce ? TIME_TO_REDUCE + 60_000 : 30_000,
    );
  }
}
