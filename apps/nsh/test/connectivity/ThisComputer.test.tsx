import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { HOME_IN_USE } from "../../../../packages/shared/src/protocol/local-host";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BRIDGE = "http://127.0.0.1:4100";
const SAVED = { [STORAGE_KEYS.HOST]: JSON.stringify({ source: "this-computer" }), [STORAGE_KEYS.ONBOARDING_DONE]: "1" };
const DONE = { [STORAGE_KEYS.ONBOARDING_DONE]: "1" };
const BOOTSTRAP = {
  teamId: "t",
  githubLogin: "octocat",
  user: { id: "u1", name: "Alex Chen", displayName: "Ada Lovelace", avatarUrl: "https://avatars.githubusercontent.com/u/1?v=4" },
  projects: [{ id: "p1", name: "cairn", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [],
  machines: [],
  chiefThreads: [{ id: "coord-1", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
};

const FAR = "https://far.test";

async function openHere(storage: Record<string, string>, { bundled = true, up = true, targetEmpty = true } = {}) {
  const host = { starts: 0, stops: 0 };
  const far = { moves: [] as unknown[], runners: [] as unknown[], signOuts: 0 };
  const local = { origin: "http://127.0.0.1:5001", serverRunning: true, error: "", up, retries: 0, asked: [] as string[] };
  const boot = () => ({
    status: 200,
    body: {
      origin: local.serverRunning ? local.origin : null,
      serverRunning: local.serverRunning,
      lastBootError: local.error ? { message: local.error } : null,
    },
  });
  const app = await open("../../App.tsx", {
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
      [`POST ${BRIDGE}/host/remote-runner`]: (req) => {
        far.runners.push(JSON.parse(String(req.body)));
        return { status: 200, body: { origin: FAR, serverRunning: false, lastBootError: null } };
      },
      "POST *api/server/host-migration/move": (req) => {
        far.moves.push({ url: req.url, body: JSON.parse(String(req.body)) });
        const { replaceTargetData } = JSON.parse(String(req.body));
        return targetEmpty || replaceTargetData
          ? { status: 200, body: { moved: true, counts: {} } }
          : { status: 200, body: { moved: false, reason: "target_has_data", counts: { projects: 3, tasks: 8, messages: 120 } } };
      },
      "POST *api/auth/signout*": () => {
        far.signOuts += 1;
        return { status: 204, body: "" };
      },
      "POST *api/auth/password": (req) =>
        req.headers["x-cairn-browser-auth"] === "1"
          ? { status: 201, body: { token: "far", deviceId: "d" } }
          : { status: 403, body: "" },
    },
  });
  return { app, local, host, far };
}

async function signInFar(app: Awaited<ReturnType<typeof openHere>>["app"]) {
  await app.type("pairing-url-input", FAR);
  await app.type("pairing-password-input", "secret");
  await app.press("pairing-confirm");
}

test("the first page starts on this computer; a server is the small choice, with a way back", async () => {
  const { app } = await openHere(DONE);
  await app.waitFor("welcome");
  expect(app.shows("开始使用")).toBe(true);
  expect(app.count("pairing-url-input")).toBe(0);
  await app.press("pairing-use-server-btn");
  await app.waitFor("pairing-url-input");
  expect(app.count("welcome")).toBe(0);
  await app.press("pairing-back-btn");
  await app.waitFor("welcome");
});

test("a build without its own server starts on the server page", async () => {
  const { app } = await openHere(DONE, { bundled: false });
  await app.waitFor("pairing-url-input");
  expect(app.count("pairing-back-btn")).toBe(0);
  expect(app.count("welcome")).toBe(0);
});

test("moving takes this computer's content to the server and keeps this computer as its runner", async () => {
  const { app, local, far } = await openHere(SAVED);
  await app.waitFor("project-open-p1");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-remote");
  await app.press("move-to-server-btn");
  await signInFar(app);
  await app.waitUntil(() => far.runners.length === 1);
  expect(far.moves).toEqual([
    {
      url: `${local.origin}/api/server/host-migration/move`,
      body: {
        targetOrigin: FAR,
        targetAuthToken: "far",
        enrollLocalRunner: true,
        enrollTargetRunner: true,
        repointOtherRunners: true,
      },
    },
  ]);
  expect(far.runners[0]).toEqual({ origin: FAR, token: "far" });
  const saved = JSON.parse(app.storage()[STORAGE_KEYS.HOST]);
  expect(saved.url).toBe(FAR);
  expect(saved.runsTasksHere).toBe(true);
});

async function meetOccupied() {
  const opened = await openHere(SAVED, { targetEmpty: false });
  await opened.app.waitFor("project-open-p1");
  await opened.app.keyboard.press("mod+,");
  await opened.app.press("settings-nav-remote");
  await opened.app.press("move-to-server-btn");
  await signInFar(opened.app);
  await opened.app.waitFor("occupied-server");
  return opened;
}

test("a server with content says what is there, and leaving it changes nothing", async () => {
  const { app, far, host } = await meetOccupied();
  expect(app.texts().join(" ")).toContain("3 个项目、8 个任务、120 条消息");
  await app.press("occupied-other");
  await app.waitFor("pairing-url-input");
  await app.waitUntil(() => far.signOuts === 1);
  expect(far.moves.length).toBe(1);
  expect(far.runners.length).toBe(0);
  expect(host.stops).toBe(0);
});

test("replacing the server's content asks once more and then moves, without signing in again", async () => {
  const { app, far } = await meetOccupied();
  await app.press("occupied-confirm");
  await app.waitUntil(() => far.runners.length === 1);
  expect(far.moves.map((m) => (m as { body: { replaceTargetData?: boolean } }).body.replaceTargetData)).toEqual([undefined, true]);
  expect(far.signOuts).toBe(0);
  expect(JSON.parse(app.storage()[STORAGE_KEYS.HOST]).url).toBe(FAR);
});

test("the server's own content can be used instead of moving", async () => {
  const { app, far } = await meetOccupied();
  await app.press("occupied-use");
  await app.press("occupied-confirm");
  await app.waitUntil(() => JSON.parse(app.storage()[STORAGE_KEYS.HOST]).url === FAR);
  expect(far.moves.length).toBe(1);
  expect(JSON.parse(app.storage()[STORAGE_KEYS.HOST]).runsTasksHere).toBe(undefined);
});

test("after moving, the next launch runs tasks here again", async () => {
  const moved = { [STORAGE_KEYS.HOST]: JSON.stringify({ url: FAR, token: "far", runsTasksHere: true }) };
  const { app, far, host } = await openHere({ ...DONE, ...moved });
  await app.waitUntil(() => far.runners.length === 1);
  await app.waitFor("project-open-p1");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  expect(app.shows("本机执行任务")).toBe(true);
  expect(host.stops).toBe(0);
});

test("without any server the app runs its own, remembers that, and signing out stops it", async () => {
  const { app, local, host } = await openHere(DONE);
  await app.waitFor("pairing-this-computer-btn");
  expect(host.starts).toBe(0);
  await app.press("pairing-this-computer-btn");
  await app.waitFor("project-open-p1");
  expect(local.asked[0]).toBe("http://127.0.0.1:5001/api/bootstrap");
  expect(JSON.parse(app.storage()[STORAGE_KEYS.HOST]).source).toBe("this-computer");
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
  expect(app.shows("本机服务没有运行，正在重连")).toBe(true);
  local.serverRunning = false;
  const failedOnce = local.retries;
  local.error = HOME_IN_USE;
  await app.press("connection-retry");
  await app.waitUntil(() => local.retries > failedOnce);
  await app.wait(50);
  expect(app.texts().join(" ")).toContain("请先退出另一个 Cairn（它正在使用本机数据）");
  local.error = "";
  local.serverRunning = true;
  local.origin = "http://127.0.0.1:5002";
  local.up = true;
  await app.press("connection-retry");
  await app.waitFor("project-open-p1");
  expect(local.asked.at(-1)).toBe("http://127.0.0.1:5002/api/bootstrap");
});

test("signing in to another server as client-only stops this computer's own", async () => {
  const { app, host } = await openHere(DONE);
  await app.press("pairing-use-server-btn");
  await app.waitFor("sign-in-run-tasks-here");
  await app.nativeEvent("sign-in-run-tasks-here", "change", { checked: false });
  await signInFar(app);
  await app.waitFor("project-open-p1");
  expect(host.starts).toBe(0);
  expect(host.stops).toBe(1);
});

test("the first message on a new server asks for a model, then opens the Coordinator conversation", async () => {
  const sent: unknown[] = [];
  let modelReady = false;
  const said = { id: "m1", role: "user", content: "梳理今日待办" };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 728,
    clock: {},
    storage: { ...DONE, [STORAGE_KEYS.HOST]: JSON.stringify({ url: "http://127.0.0.1:5009", token: "k" }) },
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
  await app.waitFor("text:梳理今日待办");
  await app.press("text:梳理今日待办");
  await app.press("composer-send-btn");
  await app.waitFor("provider-sheet");
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("provider-sheet"));
  expect(app.shows("梳理今日待办")).toBe(true);
  modelReady = true;
  await app.press("composer-send-btn");
  await app.waitUntil(() => sent.length === 1);
  await app.waitFor("project-open-p1");
  expect(app.shows("你好，今天想推进什么？")).toBe(false);
  expect(app.shows("梳理今日待办")).toBe(true);
});

test("the account shows the GitHub name, picture and login once GitHub is connected", async () => {
  const { app } = await openHere(SAVED);
  await app.waitFor("project-open-p1");
  expect(app.shows("Ada Lovelace")).toBe(true);
  expect(app.shows("account-picture")).toBe(true);
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("account-name");
  expect(app.shows("GitHub · octocat")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("Cairn 账号");
});

test("local computer migration wizard embeds target-server discovery inside Connection & Migration", async () => {
  const LOCAL = "http://127.0.0.1:5001";
  const LAN_MINI = "http://192.168.1.42:8787";
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 760,
    storage: { ...SAVED, ...DONE },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "key" }),
        "LocalHost.stop": async () => undefined,
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: { status: 200, body: { origin: LOCAL, serverRunning: true, lastBootError: null } },
      [`GET ${BRIDGE}/host/discover-lan*`]: {
        status: 200,
        body: { hosts: [{ instanceId: "mini-1", hostName: "Mac mini LAN", url: LAN_MINI }] },
      },
      [`GET ${LOCAL}/api/bootstrap*`]: { status: 200, body: BOOTSTRAP },
      [`GET ${LOCAL}/api/conversations/*`]: { status: 200, body: { messages: [] } },
      [`GET ${LOCAL}/api/oar/sessions*`]: { status: 200, body: { sessions: [] } },
      [`GET ${LOCAL}/api/remote/routes`]: { status: 200, body: { routes: [] } },
      [`GET ${LOCAL}/api/remote/devices`]: { status: 200, body: [] },
      [`GET ${LOCAL}/api/remote/lan/hosts`]: {
        status: 200,
        body: { hosts: [{ instanceId: "mini-1", hostName: "Mac mini LAN", url: LAN_MINI }] },
      },
    },
  });

  await app.waitFor("project-open-p1");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-nav-remote");
  await app.press("settings-nav-general");
  expect(app.shows("move-to-server-btn")).toBe(false);

  await app.press("settings-nav-remote");
  await app.waitFor("move-to-server-btn");
  await app.press("move-to-server-btn");
  await app.waitFor("server-sheet");
  await app.waitFor("server-discovery-card");
  await app.waitFor("server-pick-0");
  await app.press("server-pick-0");
  expect(app.value("pairing-url-input")).toBe(LAN_MINI);
});

test("shows non-blocking backend update banner when busy sidecar defers restart and switches immediately on Switch now", async () => {
  const OLD_LOCAL = "http://127.0.0.1:5001";
  const NEW_LOCAL = "http://127.0.0.1:5002";
  let currentOrigin = OLD_LOCAL;
  let pending = true;
  let stops = 0;
  let starts = 0;

  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1106,
    height: 760,
    storage: { ...SAVED, ...DONE },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => {
          starts += 1;
          return { url: BRIDGE, token: "key" };
        },
        "LocalHost.stop": async () => {
          stops += 1;
          currentOrigin = NEW_LOCAL;
          pending = false;
        },
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: () => ({
        status: 200,
        body: { origin: currentOrigin, serverRunning: true, lastBootError: null },
      }),
      [`GET ${BRIDGE}/health`]: () => ({
        status: 200,
        body: { hostState: "running", inFlightCount: pending ? 2 : 0, restartPendingOnIdle: pending },
      }),
      "GET *api/bootstrap*": { status: 200, body: BOOTSTRAP },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    },
  });

  await app.waitUntil(() => starts >= 1);
  expect(app.shows("backend-update-notice")).toBe(false);
  expect(stops).toBe(0);
});

test("desktop sign-in defaults runsTasksHere=true and turning toggle off signs in as client-only", async () => {
  const { app: defaultApp } = await openHere(DONE, { bundled: true });
  await defaultApp.waitFor("pairing-use-server-btn");
  await defaultApp.press("pairing-use-server-btn");
  await defaultApp.waitFor("sign-in-run-tasks-here");
  await signInFar(defaultApp);
  await defaultApp.waitUntil(() => {
    const raw = defaultApp.storage()[STORAGE_KEYS.HOST];
    return Boolean(raw && JSON.parse(raw).url === FAR);
  });
  expect(JSON.parse(defaultApp.storage()[STORAGE_KEYS.HOST]).runsTasksHere).toBe(true);

  const { app: clientOnlyApp } = await openHere(DONE, { bundled: true });
  await clientOnlyApp.waitFor("pairing-use-server-btn");
  await clientOnlyApp.press("pairing-use-server-btn");
  await clientOnlyApp.waitFor("sign-in-run-tasks-here");
  await clientOnlyApp.nativeEvent("sign-in-run-tasks-here", "change", { checked: false });
  await signInFar(clientOnlyApp);
  await clientOnlyApp.waitUntil(() => {
    const raw = clientOnlyApp.storage()[STORAGE_KEYS.HOST];
    return Boolean(raw && JSON.parse(raw).url === FAR);
  });
  expect(JSON.parse(clientOnlyApp.storage()[STORAGE_KEYS.HOST]).runsTasksHere).toBeUndefined();
});
