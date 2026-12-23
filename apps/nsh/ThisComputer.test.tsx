import { expect, open, test } from "nsh/test";
import { HOME_IN_USE } from "../../packages/shared/src/protocol/local-host";

const BRIDGE = "http://127.0.0.1:4100";
const SAVED = { "cairn.host.v1": JSON.stringify({ source: "this-computer" }), "cairn.onboarding.done.v1": "1" };
const DONE = { "cairn.onboarding.done.v1": "1" };
const BOOTSTRAP = {
  teamId: "t",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

async function openHere(storage: Record<string, string>, { bundled = true, up = true } = {}) {
  const host = { starts: 0, stops: 0 };
  const local = { origin: "http://127.0.0.1:5001", serverRunning: true, error: "", up, retries: 0, asked: [] as string[] };
  const boot = () => ({
    status: 200,
    body: {
      origin: local.serverRunning ? local.origin : null,
      serverRunning: local.serverRunning,
      lastBootError: local.error ? { message: local.error } : null,
    },
  });
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    clock: {},
    storage,
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": bundled,
        "LocalHost.start": async () => {
          host.starts += 1;
          return { url: BRIDGE, token: "key" };
        },
        "LocalHost.stop": async () => {
          host.stops += 1;
        },
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: (req) => {
        expect(req.headers.authorization).toBe("Bearer key");
        return boot();
      },
      [`POST ${BRIDGE}/host/boot/retry`]: () => {
        local.retries += 1;
        return local.error ? { status: 400, body: { error: local.error } } : boot();
      },
      "GET *api/bootstrap": (req) => {
        local.asked.push(req.url);
        return local.up ? { status: 200, body: BOOTSTRAP } : { status: 502, body: "" };
      },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/auth/password": { status: 201, body: { token: "far", deviceId: "d" } },
    },
  });
  return { app, local, host };
}

test("a build without its own server offers only signing in", async () => {
  const { app } = await openHere(DONE, { bundled: false });
  await app.waitFor("pairing-view");
  expect(app.count("pairing-this-computer-btn")).toBe(0);
});

test("without any server the app runs its own, remembers that, and signing out stops it", async () => {
  const { app, local, host } = await openHere(DONE);
  await app.waitFor("pairing-this-computer-btn");
  expect(host.starts).toBe(0);
  await app.press("pairing-this-computer-btn");
  await app.waitFor("project-open-p1");
  expect(local.asked[0]).toBe("http://127.0.0.1:5001/api/bootstrap");
  expect(JSON.parse(app.storage()["cairn.host.v1"]).source).toBe("this-computer");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("sign-out-host-btn");
  const started = host.starts;
  await app.press("sign-out-host-btn");
  await app.waitFor("pairing-view");
  await app.wait(60_000);
  expect(host.stops).toBe(1);
  expect(host.starts).toBe(started);
});

test("the next launch starts this computer's server by itself", async () => {
  const { app, host } = await openHere(SAVED);
  await app.waitFor("project-open-p1");
  expect(host.starts).toBeGreaterThan(0);
  expect(app.count("pairing-view")).toBe(0);
});

test("a server that ended is started again and its new address is used", async () => {
  const { app, local } = await openHere(SAVED, { up: false });
  await app.waitFor("connection-retry");
  expect(app.shows("这台 Mac 上的服务没有运行")).toBe(true);
  local.serverRunning = false;
  const failedOnce = local.retries;
  local.error = HOME_IN_USE;
  await app.press("connection-retry");
  await app.waitUntil(() => local.retries > failedOnce);
  await app.wait(50);
  expect(app.texts().join(" ")).toContain("请先退出另一个 Cairn（它正在用这台 Mac 上的数据）");
  local.error = "";
  local.serverRunning = true;
  local.origin = "http://127.0.0.1:5002";
  local.up = true;
  await app.press("connection-retry");
  await app.waitFor("project-open-p1");
  expect(local.asked.at(-1)).toBe("http://127.0.0.1:5002/api/bootstrap");
});

test("a server that ends while the app is open is started again without a word", async () => {
  const { app, local } = await openHere(SAVED);
  await app.waitFor("project-open-p1");
  local.origin = "http://127.0.0.1:5003";
  await app.waitUntil(() => local.asked.at(-1) === "http://127.0.0.1:5003/api/bootstrap");
  await app.wait(50);
  expect(app.count("connection-retry")).toBe(0);
  expect(app.count("project-open-p1")).toBe(1);
  const settled = local.asked.length;
  await app.wait(60_000);
  expect(local.asked.length).toBe(settled);
});

test("signing in to another server stops this computer's own", async () => {
  const { app, host } = await openHere(DONE);
  await app.waitFor("pairing-view");
  await app.type("pairing-url-input", "https://far.test");
  await app.type("pairing-password-input", "secret");
  await app.press("pairing-submit-btn");
  await app.waitFor("project-open-p1");
  expect(host.starts).toBe(0);
  expect(host.stops).toBe(1);
});

test("the first message on a new server asks for a model, then opens the Coordinator conversation", async () => {
  const sent: unknown[] = [];
  let modelReady = false;
  const said = { id: "m1", role: "user", content: "检查在线执行机状态" };
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    clock: {},
    storage: { ...DONE, "cairn.host.v1": JSON.stringify({ url: "http://127.0.0.1:5009", token: "k" }) },
    network: {
      "GET *api/bootstrap": () => ({
        status: 200,
        body: sent.length > 0 ? BOOTSTRAP : { ...BOOTSTRAP, projects: [], chiefThreads: [], coordinatorChief: null },
      }),
      "GET *api/conversations/*": { status: 200, body: { messages: [said] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "POST *api/teams/t/chief/threads": (req) => {
        if (!modelReady) return { status: 409, body: { error: "no coordinator routing rule", reason: "coordinator-not-ready" } };
        sent.push(req.body);
        return { status: 201, body: { thread: { id: "coord-1" }, message: said } };
      },
    },
  });
  await app.waitFor("text:检查在线执行机状态");
  await app.press("text:检查在线执行机状态");
  await app.press("composer-send-btn");
  await app.waitFor("text:接入你的模型");
  while (app.count("onboard-next-btn") > 0) {
    await app.press("onboard-next-btn");
    await app.wait(400);
  }
  expect(app.shows("检查在线执行机状态")).toBe(true);
  modelReady = true;
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent.length === 1);
  await app.waitFor("project-open-p1");
  expect(app.shows("你好，今天想推进什么？")).toBe(false);
  expect(app.shows("检查在线执行机状态")).toBe(true);
});
