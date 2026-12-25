import { expect, test } from "nsh/test";
import { open } from "./test/open-app";

const machine = (id: string, name: string, desktop: { ready: boolean; reason?: string }) => ({
  id, name, displayName: name, online: true, vendors: [], capabilities: { osPlatform: "darwin", desktop },
});

const BOOT = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  machines: [machine("m1", "Mac mini", { ready: true }), machine("m2", "Air", { ready: false, reason: "needs-permission" })],
  todos: [
    { id: "t1", title: "第一件事", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 1 },
    { id: "t2", title: "第二件事", projectId: "p1", section: "needs_input", phase: "waiting", seqNum: 2 },
  ],
  chiefThreads: [{ id: "thread-p1", projectId: "p1" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
};

const start = (network: Record<string, unknown> = {}, options: Record<string, unknown> = {}) =>
  open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {
      "GET *api/teams/team-demo/memories": { status: 200, body: { files: [] } },
      "GET *api/bootstrap": { status: 200, body: BOOT },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      ...network,
    } as never,
    ...options,
  });

type App = Awaited<ReturnType<typeof start>>;
const box = (app: App, id: string) => app.layout(id)!;
const right = (app: App, id: string) => box(app, id).x + box(app, id).width;

test("toolbar hover circles sit the same distance from every edge of their capsule", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");
  const margins = (first: string, last: string, capsule: string) => {
    const shell = box(app, capsule);
    const a = box(app, first);
    return [a.x - shell.x, a.y - shell.y, shell.x + shell.width - right(app, last), shell.y + shell.height - a.y - a.height];
  };
  expect(margins("right-toggle-btn", "right-toggle-btn", "right-toolbar")).toEqual([4, 4, 4, 4]);
  expect(margins("place-menu-trigger", "sidebar-search-btn", "sidebar-actions")).toEqual([4, 4, 4, 4]);
  await app.press("right-toggle-btn");
  await app.wait(300);
  expect(margins("right-expand-btn", "right-close-btn", "right-toolbar")).toEqual([4, 4, 4, 4]);
});

test("a panel toggle never moves under the pointer", async () => {
  const app = await start();
  await app.waitFor("right-toggle-btn");
  const left = box(app, "sidebar-collapse-btn");
  const end = box(app, "right-toggle-btn");
  await app.press("sidebar-collapse-btn");
  await app.press("right-toggle-btn");
  await app.wait(300);
  expect(box(app, "sidebar-expand-btn")).toEqual(left);
  expect(box(app, "right-close-btn")).toEqual(end);
});

test("both panels slide in 200 ms while the conversation is already laid out", async () => {
  const app = await start({}, { clock: {} });
  await app.waitFor("right-toggle-btn");
  const clock = app.clock!;
  clock.pause();
  const pane = () => ({ x: box(app, "conversation-pane").x, width: box(app, "conversation-pane").width });
  for (const [press, panel] of [
    ["sidebar-collapse-btn", "sidebar"],
    ["right-toggle-btn", "right-panel"],
  ] as const) {
    await app.press(press);
    await clock.runFor(60);
    const early = pane();
    expect(app.shows(panel)).toBe(true);
    await clock.runFor(200);
    expect(pane()).toEqual(early);
  }
  expect(app.shows("sidebar")).toBe(false);
  expect(app.shows("right-panel")).toBe(true);
  await app.press("right-close-btn");
  await clock.runFor(100);
  expect(app.shows("right-panel")).toBe(true);
  await clock.runFor(140);
  expect(app.shows("right-panel")).toBe(false);
});

test("the title keeps its distance from the buttons beside it", async () => {
  const app = await start();
  await app.waitFor("thread-title-trigger");
  const openGap = box(app, "thread-title-trigger").x - box(app, "conversation-pane").x;
  await app.press("sidebar-collapse-btn");
  await app.wait(300);
  expect(box(app, "thread-title-trigger").x - right(app, "sidebar-actions")).toBe(openGap);
});

test("the sidebar still answers clicks and its edge still drags", async () => {
  const app = await start();
  await app.waitFor("sidebar-usage-btn");
  const width = box(app, "sidebar").width;
  await app.drag("调整面板宽度", { x: 60 });
  expect(box(app, "sidebar").width).toBe(width + 60);
});

test("a form's pop-up is as wide as its value", async () => {
  const app = await start({ "GET *api/teams/team-demo/secrets": { status: 200, body: { secrets: [] } } });
  await app.waitFor("composer-input");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-advanced-toggle");
  await app.press("settings-nav-secrets");
  await app.press("secret-new");
  await app.waitFor("secret-delivery");
  expect(box(app, "secret-delivery").width < 200).toBe(true);
  expect(right(app, "secret-delivery")).toBe(right(app, "secret-name"));
  expect(app.shows("secret-origin")).toBe(false);
  await app.press("secret-delivery");
  await app.chooseMenuItem("HTTP 请求头");
  expect(app.texts()).toContain("只加到指定网站的请求里");
  expect(app.shows("secret-origin")).toBe(true);
});

test("the transcript stays at its end through every way of resizing it", async () => {
  const messages = Array.from({ length: 16 }, (_, i) => ({
    id: `m${i}`,
    role: i % 2 ? "assistant" : "user",
    content: i === 15 ? "最后一条" : `第 ${i} 条：${"用来撑高的内容，窗口变窄时会换行。".repeat(12)}`,
    createdAt: 1_790_000_000_000 + i * 1000,
  }));
  const app = await start({ "GET *api/conversations/*": { status: 200, body: { messages } } });
  await app.waitFor("text:最后一条");
  await app.wait(900);
  const atEnd = (step: string) => expect([step, app.layout("text:最后一条")?.clipped]).toEqual([step, false]);
  atEnd("start");
  for (const id of ["right-toggle-btn", "right-expand-btn", "sidebar-collapse-btn", "right-close-btn", "right-toggle-btn", "sidebar-expand-btn", "right-close-btn"]) {
    await app.press(id);
    await app.wait(400);
    if (id !== "right-expand-btn" && id !== "sidebar-collapse-btn") atEnd(id);
  }
  await app.setViewport(920, 600);
  await app.wait(400);
  atEnd("smaller window");
  await app.press("right-toggle-btn");
  await app.wait(400);
  atEnd("smaller window with the panel");
  await app.keyboard.press("mod+plus");
  await app.wait(400);
  atEnd("zoomed");
});

test("the toolbar stays inside a sidebar that a tight window made narrower", async () => {
  const app = await start();
  for (let i = 0; i < 6; i++) await app.keyboard.press("mod+=");
  await app.keyboard.press("mod+alt+shift+t");
  await app.wait(400);
  expect(right(app, "sidebar") - right(app, "sidebar-actions")).toBeGreaterThan(8);
});
