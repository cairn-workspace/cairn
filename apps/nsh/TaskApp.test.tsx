import { expect, open, test } from "nsh/test";
import type { StubRequest, StubResponse } from "nsh/test";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { NETWORK, SIGNED_IN, SITUATIONS, TASK_APP } from "./feature-map/world";

const ok = (body: unknown): StubResponse => ({ status: 200, body });
const FAILURE = { kind: "exited", reason: "Error: DATABASE_URL is not set", output: ["$ pnpm dev", "Error: DATABASE_URL is not set"] };
const READY = { status: "ready", startedAt: null, port: undefined };
const AWAY = { ...READY, machineId: "m2" };

const boot = async (first: Record<string, unknown>, refuse = false) => {
  const situation = SITUATIONS["task-made-an-app"];
  const saw = { actions: [] as string[], sent: [] as string[] };
  let current: Record<string, unknown> = { ...TASK_APP, ...first };
  const bootstrap = () => {
    const base = (NETWORK["GET *api/bootstrap"] as StubResponse).body as { todos: { id: string }[] };
    return ok({ ...base, todos: base.todos.map((todo) => (todo.id === "t-merge" ? { ...todo, app: current } : todo)) });
  };
  const next: Record<string, Record<string, unknown>> = {
    start: { status: "starting", step: "setup" },
    stop: { status: "stopped" },
    fix: { status: "fixing", failure: FAILURE },
  };
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    modules: situation.modules,
    storage: {
      ...SIGNED_IN,
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "t", name: "Mac Studio", runsTasksHere: true }),
      [STORAGE_KEYS.ACTIVE_VIEW]: JSON.stringify({ cacheKey: "https://cairn.test", view: { kind: "worker", todoId: "t-merge" } }),
    },
    network: {
      ...NETWORK,
      ...situation.network,
      "GET *api/bootstrap": bootstrap,
      "GET *api/todos/t-merge/design": ok({ pages: [] }),
      "POST *api/todos/t-merge/app": (request: StubRequest) => {
        const { action } = JSON.parse(String(request.body)) as { action: string };
        saw.actions.push(action);
        if (refuse) return { status: 503, body: { error: "runner offline" } };
        current = { ...TASK_APP, ...current, ...next[action] };
        return ok({ app: current });
      },
      "GET *api/todos/t-merge/app/output": ok({ lines: ["$ pnpm dev", "ready in 412 ms"] }),
      "POST *api/oar/sessions/*/input": (request: StubRequest) => {
        saw.sent.push(JSON.parse(String(request.body)).text);
        return ok({});
      },
    },
  });
  await app.waitFor("task-app-t-merge");
  return { app, saw };
};

test("trying an app starts it and opens its tab", async () => {
  const { app, saw } = await boot(READY);
  await app.press("task-app-act-t-merge");
  await app.waitFor("task-app-tab");
  await app.waitFor('text="安装需要的组件"');
  expect(saw.actions[0]).toBe("start");
});

test("a running app shows its page, its output and stops from the menu", async () => {
  const { app, saw } = await boot({ status: "running", port: 41877 });
  await app.press("task-app-open-t-merge");
  await app.waitFor("task-app-page");
  await app.waitFor("right-annotate-btn");
  await app.press("right-app-menu");
  await app.chooseMenuItem("查看输出");
  await app.waitFor('text="ready in 412 ms"');
  await app.press("right-app-menu");
  await app.chooseMenuItem("停止");
  await app.waitFor("task-app-start");
  expect(saw.actions).toEqual(["keep", "stop"]);
});

test("a failed app says why and hands the output to the task", async () => {
  const { app, saw } = await boot({ status: "failed", failure: FAILURE });
  await app.press("task-app-open-t-merge");
  await app.waitFor("task-app-failure");
  await app.press("task-app-fix");
  await app.waitFor('text="正在修记账小本"');
  expect(saw.actions).toEqual(["fix"]);
  expect(saw.sent[0]).toContain("DATABASE_URL is not set");
});

test("an app on another computer cannot be started here", async () => {
  const { app } = await boot(AWAY);
  expect(app.count("task-app-act-t-merge")).toBe(0);
  await app.waitFor('text="在 MacBook Air 上，去那台电脑打开"');
});

test("a start the server refuses leaves the button in place", async () => {
  const { app, saw } = await boot(READY, true);
  await app.press("task-app-act-t-merge");
  await app.waitFor("toast-banner");
  await app.waitFor("task-app-act-t-merge");
  expect(saw.actions).toEqual(["start"]);
});

test("the card wears the app's own icon, or a coloured letter until there is one", async () => {
  const icon = `data:image/svg+xml;base64,${btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="red"/></svg>')}`;
  const bare = await boot(READY);
  await bare.app.waitFor("task-app-letter");
  expect(await bare.app.count("task-app-icon")).toBe(0);
  const own = await boot({ status: "stopped", icon });
  await own.app.waitFor("task-app-icon");
  expect(await own.app.count("task-app-letter")).toBe(0);
});
