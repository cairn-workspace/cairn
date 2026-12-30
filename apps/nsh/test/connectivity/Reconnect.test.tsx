import { expect, test } from "nsh/test";
import { open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BOOTSTRAP = {
  teamId: "t",
  user: { id: "u1", name: "Alex Chen", email: "alex@example.com" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

async function openAgainst(answer: () => { status: number; body: unknown }) {
  const asked = { count: 0 };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    clock: {},
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": () => {
        asked.count += 1;
        return answer();
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  return { app, asked };
}

test("a server that was away when the app started is tried again until it answers", async () => {
  let up = false;
  const { app, asked } = await openAgainst(() => (up ? { status: 200, body: BOOTSTRAP } : { status: 502, body: "<html>" }));
  await app.waitFor("connection-retry");
  expect(app.shows("服务器暂时出错（502），正在重连")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("HTTP");
  const before = asked.count;
  await app.wait(2100);
  expect(asked.count).toBe(before + 1);
  up = true;
  await app.wait(4100);
  await app.waitFor("project-open-p1");
  expect(app.count("connection-retry")).toBe(0);
  const settled = asked.count;
  await app.wait(60_000);
  expect(asked.count).toBe(settled);
});

test("messages that did not load can be asked for again", async () => {
  let up = false;
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": () =>
        up ? { status: 200, body: { messages: [{ id: "a1", role: "assistant", content: "改好了" }] } } : { status: 503, body: "" },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });
  await app.waitFor("messages-retry");
  up = true;
  await app.press("messages-retry");
  await app.waitFor("text:改好了");
  expect(app.count("messages-retry")).toBe(0);
});

test("coming back to the window tries at once", async () => {
  let up = false;
  const { app } = await openAgainst(() => (up ? { status: 200, body: BOOTSTRAP } : { status: 503, body: {} }));
  await app.waitFor("connection-retry");
  await app.setLifecycle("inactive");
  up = true;
  await app.setLifecycle("active");
  await app.waitFor("project-open-p1", { timeout: 500 });
});

test("an expired login leads to the sign-in page with the address filled in, and is not retried", async () => {
  const { app, asked } = await openAgainst(() => ({ status: 401, body: { error: "Unauthorized" } }));
  await app.waitFor("connection-sign-in");
  expect(app.shows("登录已失效")).toBe(true);
  const before = asked.count;
  await app.wait(60_000);
  expect(asked.count).toBe(before);
  await app.press("connection-sign-in");
  await app.waitFor("pairing-view");
  await app.waitFor("text:https://cairn.test");
});

test("the notice about a lost server moves nothing in the conversation", async () => {
  let up = true;
  const network = {
    "GET *api/bootstrap": () => (up ? { status: 200, body: BOOTSTRAP } : { status: 503, body: {} }),
    "GET *api/conversations/*": () =>
      up ? { status: 200, body: { messages: [{ id: "a1", role: "assistant", content: "改好了" }] } } : { status: 503, body: {} },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
  };
  const window = { platform: "macos", width: 1106, height: 728 } as const;
  const first = await open("../../App.tsx", { ...window, storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" }, network });
  await first.waitFor("text:改好了");
  up = false;
  const app = await open("../../App.tsx", { ...window, storage: first.storage(), network });
  await app.waitFor("connection-notice");
  await app.waitFor("text:改好了");
  const places = () => ["text:改好了", "composer-bar"].map((name) => app.layout(name)!.y);
  const lost = places();
  const notice = app.layout("connection-notice")!;
  await app.keyboard.press("mod+shift+c");
  await app.waitFor("toast-banner");
  await app.waitUntil(() => app.layout("toast-banner")!.y >= notice.y + notice.height);
  expect(app.layout("connection-notice")!.y).toBe(notice.y);
  up = true;
  await app.press("connection-retry");
  await app.waitUntil(() => !app.shows("connection-notice"));
  expect(places()).toEqual(lost);
});

test("the task list does not claim to be empty before the server has answered", async () => {
  const { app } = await openAgainst(() => ({ status: 503, body: {} }));
  await app.waitFor("connection-retry");
  await app.press("right-toggle-btn");
  await app.waitFor("right-close-btn");
  expect(app.shows("还没有任务")).toBe(false);
});
