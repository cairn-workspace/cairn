import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { openAsSignedInUser } from "../journey-fixtures";

const HOST = "https://cairn.test";
const TEXT = "看看登录为什么跳回首页";
const EMPTY = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", baseBranch: "main" }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "c1", chief: {} },
  todos: [],
  machines: [],
};
const NO_MODEL = { status: 409, body: { error: "no model", reason: "coordinator-not-ready" } };

test("sending without a model asks for one over the conversation, and Escape goes back to the message", async () => {
  const app = await openAsSignedInUser({ bootstrap: EMPTY, network: { "POST *api/conversations/*/messages": NO_MODEL } });
  await app.waitFor("start-page");
  await app.type("composer-input", TEXT);
  await app.press("composer-send-btn");
  await app.waitFor("provider-sheet");
  expect(app.shows("onboarding-overlay")).toBe(false);
  expect(app.shows("composer-bar")).toBe(true);
  expect(app.shows("toast-banner")).toBe(false);
  expect(app.count("text:先接入一个模型，再发送这条消息")).toBe(1);
  expect(app.texts().filter((text) => text.startsWith("没有在线的设备"))).toHaveLength(1);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("provider-sheet"));
  expect(app.value("composer-input")).toBe(TEXT);
});

test("a project created from the sidebar opens, and one created in Settings leaves the conversation alone", async () => {
  let projects = EMPTY.projects;
  const app = await openAsSignedInUser({
    network: {
      "GET *api/bootstrap": () => ({ status: 200, body: { ...EMPTY, projects } }),
      "POST *api/teams/team-demo/projects": (request: { body?: unknown }) => {
        const { name } = JSON.parse(String(request.body)) as { name: string };
        const created = { id: `p${projects.length + 1}`, name, icon: "folder", baseBranch: "main" };
        projects = [...projects, created];
        return { status: 201, body: created };
      },
      "PATCH *api/projects/*": { status: 200, body: {} },
      "GET *api/teams/*": { status: 200, body: {} },
    } as never,
  });
  await app.waitFor("start-page");
  await app.press("new-project-btn");
  await app.type("project-name", "付款页");
  await app.press("create-project-sheet-confirm");
  await app.waitFor("text:准备处理付款页");
  await app.waitUntil(() =>
    Object.entries(app.storage()).some(
      ([k, v]) =>
        (k === STORAGE_KEYS.CACHE_BOOTSTRAP || k.startsWith(STORAGE_KEYS.CACHE_BOOTSTRAP_PREFIX)) &&
        v.includes("付款页"),
    ),
  );
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-projects");
  await app.waitFor("projects-new");
  await app.press("projects-new");
  await app.type("project-name", "登录页");
  await app.press("create-project-sheet-confirm");
  await app.waitFor("settings-project-row-p3");
  expect(app.shows("text:准备处理付款页")).toBe(true);
});

test("an empty page without the server keeps its greeting, and a message that cannot leave is told once", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    network: {},
    storage: {
      [STORAGE_KEYS.HOST]: JSON.stringify({ url: HOST, token: "t", name: "test" }),
      [STORAGE_KEYS.ONBOARDING_DONE]: "1",
      [STORAGE_KEYS.CACHE_BOOTSTRAP]: JSON.stringify({ hostUrl: HOST, data: EMPTY }),
      [STORAGE_KEYS.CACHE_MESSAGES]: JSON.stringify([{ conversationId: "c1", messages: [] }]),
    },
  });
  await app.waitFor("connection-notice");
  expect(app.shows("start-page")).toBe(true);
  const bar = app.layout("composer-bar")!;
  expect(Math.abs(bar.y + bar.height / 2 - 410)).toBeLessThan(12);
  await app.type("composer-input", TEXT);
  await app.press("composer-send-btn");
  await app.waitFor("text:立即发送");
  expect(app.texts()).not.toContain("等待网络");
  expect(app.texts().some((text) => text.includes(TEXT))).toBe(true);
  expect(app.texts().filter((text) => text.includes("连不上 cairn.test"))).toHaveLength(1);
  await app.waitFor("connection-notice");
});

test("coming back to an empty conversation the server cannot read again keeps its start page", async () => {
  let up = true;
  const app = await openAsSignedInUser({
    network: {
      "GET *api/bootstrap": { status: 200, body: { ...EMPTY, chiefThreads: [...EMPTY.chiefThreads, { id: "c2", projectId: "p1", title: "cairn" }] } },
      "GET *api/conversations/*": () => (up ? { status: 200, body: { messages: [] } } : { status: 503, body: {} }),
    } as never,
  });
  await app.waitFor("text:你好，今天想推进什么？");
  await app.press("project-open-p1");
  await app.waitFor("text:准备处理 cairn");
  up = false;
  await app.press("nav-coordinator");
  await app.waitFor("messages-retry");
  expect(app.shows("text:你好，今天想推进什么？")).toBe(true);
});
