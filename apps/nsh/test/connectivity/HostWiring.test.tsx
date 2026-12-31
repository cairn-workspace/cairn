import { expect, test } from "nsh/test";
import { openChinese as open } from "../open-app";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";

const BRIDGE = "http://127.0.0.1:4199";
const LOCAL_URL = "http://127.0.0.1:5101";
const REMOTE_A = "https://studio.cairn.test";
const REMOTE_B = "https://staging.cairn.test";
const DONE = { [STORAGE_KEYS.ONBOARDING_DONE]: "1" };

const BOOTSTRAP_A = {
  teamId: "team-a",
  user: { id: "u1", name: "Alex Chen", email: "alex@cairn.test" },
  projects: [{ id: "p-a", name: "alpha", icon: "cloud", group: "项目", baseBranch: "main" }],
  todos: [],
  machines: [
    { id: "m-local", name: "Mac mini", kind: "local", online: true, acceptsAutoDispatch: true },
    { id: "m-remote", name: "Studio Mac", kind: "remote", online: true, acceptsAutoDispatch: true },
  ],
  chiefThreads: [{ id: "coord-a", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-a", chief: {} },
};

const BOOTSTRAP_B = {
  ...BOOTSTRAP_A,
  teamId: "team-b",
  projects: [{ id: "p-b", name: "beta", icon: "cloud", group: "项目", baseBranch: "main" }],
  chiefThreads: [{ id: "coord-b", title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-b", chief: {} },
};

async function openHarness(options?: {
  savedHosts?: Array<Record<string, unknown>>;
  activeHost?: Record<string, unknown>;
  remoteBStatus?: number;
  runnerFail?: boolean;
  awakeFail?: boolean;
}) {
  const active = options?.activeHost ?? {
    id: "remote-a",
    name: "Studio",
    url: REMOTE_A,
    token: "tok-a",
    source: "paired",
    runsTasksHere: true,
  };
  const savedHosts = options?.savedHosts ?? [
    { id: "this-computer", name: "本机", url: "", token: "this-computer", source: "this-computer" },
    active,
    { id: "remote-b", name: "Staging", url: REMOTE_B, token: "tok-b", source: "paired" },
  ];
  const state = {
    awakeMode: "off" as "off" | "when_runner_active" | "always",
    awakeActive: false,
    unlockEnabled: false,
    unlockUsername: null as string | null,
    runner: "on" as "on" | "off" | "starting" | "served" | "failed",
    runnerFail: options?.runnerFail ?? false,
    awakeFail: options?.awakeFail ?? false,
    remoteBStatus: options?.remoteBStatus ?? 200,
    presenceWindows: [] as Array<Record<string, unknown>>,
    presencePushes: [] as Array<Record<string, unknown>>,
    awakePosts: [] as Array<Record<string, unknown>>,
    unlockPosts: [] as Array<Record<string, unknown>>,
    unlockDeletes: 0,
    runnerPosts: [] as Array<Record<string, unknown>>,
    stops: 0,
  };
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1200,
    height: 800,
    clock: {},
    storage: {
      ...DONE,
      [STORAGE_KEYS.HOST]: JSON.stringify(active),
      [STORAGE_KEYS.HOSTS]: JSON.stringify(savedHosts),
    },
    modules: {
      os: { homedir: () => "/nobody" },
      "cairn/native": {
        "LocalHost.available": true,
        "LocalHost.start": async () => ({ url: BRIDGE, token: "bridge-tok" }),
        "LocalHost.stop": async () => {
          state.stops += 1;
        },
      },
    },
    network: {
      [`GET ${BRIDGE}/host/boot`]: {
        status: 200,
        body: { origin: LOCAL_URL, serverRunning: true, lastBootError: null },
      },
      [`POST ${BRIDGE}/host/remote-runner`]: {
        status: 200,
        body: { origin: REMOTE_A, serverRunning: false, lastBootError: null },
      },
      [`GET ${BRIDGE}/host/tray`]: () => ({
        status: 200,
        body: {
          runner: state.runner,
          keepAwake: state.awakeMode === "off" ? "system" : "screen-on",
          lidClosedAvailable: true,
          activeHostId: "local",
          activeOrigin: REMOTE_A,
          machineId: "m-local",
        },
      }),
      [`GET ${BRIDGE}/host/events`]: { status: 200, body: "" },
      [`POST ${BRIDGE}/host/runner`]: (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { enabled?: boolean };
        state.runnerPosts.push(body);
        if (state.runnerFail) return { status: 500, body: { error: "runner crashed" } };
        state.runner = body.enabled ? "on" : "off";
        return {
          status: 200,
          body: {
            enabled: Boolean(body.enabled),
            tray: {
              runner: state.runner,
              keepAwake: state.awakeMode === "off" ? "system" : "screen-on",
              lidClosedAvailable: true,
              activeHostId: "local",
              activeOrigin: REMOTE_A,
          machineId: "m-local",
            },
          },
        };
      },
      [`GET ${BRIDGE}/host/awake`]: () => ({
        status: 200,
        body: {
          mode: state.awakeMode,
          runnerActive: state.runner === "on",
          active: state.awakeActive,
          keepAwake: state.awakeMode === "off" ? "system" : "screen-on",
        },
      }),
      [`POST ${BRIDGE}/host/awake`]: (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { mode?: "off" | "when_runner_active" | "always" };
        state.awakePosts.push(body);
        if (state.awakeFail) return { status: 500, body: { error: "caffeinate failed" } };
        state.awakeMode = body.mode ?? "off";
        state.awakeActive = state.awakeMode === "always" || (state.awakeMode === "when_runner_active" && state.runner === "on");
        return {
          status: 200,
          body: {
            mode: state.awakeMode,
            runnerActive: state.runner === "on",
            active: state.awakeActive,
            keepAwake: state.awakeMode === "off" ? "system" : "screen-on",
          },
        };
      },
      [`GET ${BRIDGE}/host/macos-unlock`]: () => ({
        status: 200,
        body: {
          supported: true,
          enabled: state.unlockEnabled,
          username: state.unlockUsername,
          defaultUsername: "ian",
        },
      }),
      [`POST ${BRIDGE}/host/macos-unlock`]: (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as { username?: string; password?: string };
        state.unlockPosts.push(body);
        state.unlockEnabled = true;
        state.unlockUsername = body.username?.trim() || "ian";
        return {
          status: 200,
          body: {
            supported: true,
            enabled: true,
            username: state.unlockUsername,
            defaultUsername: "ian",
          },
        };
      },
      [`DELETE ${BRIDGE}/host/macos-unlock`]: () => {
        state.unlockDeletes += 1;
        state.unlockEnabled = false;
        state.unlockUsername = null;
        return {
          status: 200,
          body: {
            supported: true,
            enabled: false,
            username: null,
            defaultUsername: "ian",
          },
        };
      },
      [`POST ${BRIDGE}/host/presence/window`]: (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        state.presenceWindows.push(body);
        return { status: 200, body };
      },
      [`POST ${BRIDGE}/host/presence/push`]: (req) => {
        const body = JSON.parse(String(req.body ?? "{}")) as Record<string, unknown>;
        state.presencePushes.push(body);
        return { status: 200, body: { ok: true, status: 200 } };
      },
      [`GET ${REMOTE_A}/api/bootstrap`]: { status: 200, body: BOOTSTRAP_A },
      [`GET ${REMOTE_B}/api/bootstrap`]: () =>
        state.remoteBStatus === 200
          ? { status: 200, body: BOOTSTRAP_B }
          : { status: state.remoteBStatus, body: { error: "Unreachable staging" } },
      [`GET ${LOCAL_URL}/api/bootstrap`]: { status: 200, body: BOOTSTRAP_A },
      "GET *api/conversations/*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/teams/*/accounts/*": { status: 200, body: { accounts: {} } },
    },
  });
  return { app, state };
}

test("saved servers switch cleanly, roll back on failure, and can remove inactive entries", async () => {
  const { app, state } = await openHarness({ remoteBStatus: 503 });
  await app.waitFor("project-open-p-a");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-machines");
  await app.waitFor("saved-hosts-list");
  expect(app.shows("saved-host-remote-a")).toBe(true);
  expect(app.shows("saved-host-remote-b")).toBe(true);

  await app.press("switch-saved-host-remote-b");
  await app.waitFor("text:切换服务器失败：Unreachable staging");
  expect(app.count("host-switch-error")).toBe(0);
  expect(JSON.parse(app.storage()[STORAGE_KEYS.HOST]).url).toBe(REMOTE_A);
  expect(state.stops).toBe(0);

  state.remoteBStatus = 200;
  await app.press("switch-saved-host-remote-b");
  await app.waitUntil(() => JSON.parse(app.storage()[STORAGE_KEYS.HOST]).url === REMOTE_B);
  await app.press("remove-saved-host-remote-a");
  await app.waitUntil(() => app.count("saved-host-remote-a") === 0);
});

test("keep-awake mode, macOS unlock keychain, presence reporting, and local runner toggle work with rollback", async () => {
  const { app, state } = await openHarness({ runnerFail: true });
  await app.waitFor("project-open-p-a");
  await app.waitUntil(() => state.presencePushes.length >= 1);

  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("local-host-controls");
  await app.waitFor("awake-mode-picker");
  await app.waitFor("macos-unlock-save-btn");
  await app.press("macos-unlock-save-btn");
  await app.waitFor("macos-unlock-sheet");
  await app.type("macos-unlock-password-input", "s3cr3t-pass");
  await app.press("macos-unlock-sheet-confirm");
  await app.waitUntil(() => state.unlockPosts.length === 1);
  expect(state.unlockPosts[0]).toMatchObject({ username: "ian", password: "s3cr3t-pass" });
  await app.waitFor("macos-unlock-clear-btn");
  await app.press("macos-unlock-clear-btn");
  await app.waitUntil(() => state.unlockDeletes === 1);

  await app.waitFor("local-runner-toggle");
  await app.nativeEvent("local-runner-toggle", "change", { checked: false });
  await app.waitUntil(() => state.runnerPosts.length === 1);
  await app.waitFor("local-runner-error");
  expect(state.runner).toBe("on");

  state.runnerFail = false;
  await app.nativeEvent("local-runner-toggle", "change", { checked: false });
  await app.waitUntil(() => state.runnerPosts.length === 2 && state.runner === "off");
});

test("tray popover shows local runner state and rolls back on failure", async () => {
  const { app, state } = await openHarness({ runnerFail: true });
  await app.waitFor("project-open-p-a");
  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-local-runner-row");
  expect(app.shows("2 台在线")).toBe(true);
  expect(app.texts().join(" ")).not.toContain("2/2 在线");
  expect(app.texts().join(" ")).not.toContain("1/1 在线");
  expect(app.texts().filter((t) => t === "本机").length).toBe(1);
  expect(app.texts().join(" ")).not.toContain("本机执行机");
  expect(app.shows("Mac mini")).toBe(true);
  expect(app.shows("Studio Mac")).toBe(true);
  expect(app.shows("tray-machine-m-remote")).toBe(true);
  expect(app.shows("订阅账号")).toBe(true);
  expect(app.shows("还没有登录账号")).toBe(true);
  expect(app.texts().includes("0")).toBe(false);
  await app.press("tray-local-runner-row");
  await app.waitUntil(() => state.runnerPosts.length === 1);
  expect(state.runner).toBe("on");
  await app.waitUntil(() => app.texts().join(" ").includes("运行中"));
});

test("keep-awake mode persists to /host/awake and rolls back on failure", async () => {
  const { app, state } = await openHarness({ awakeFail: true });
  await app.waitFor("project-open-p-a");
  await app.keyboard.press("mod+shift+s");
  await app.waitFor("tray-awake-btn");
  await app.press("tray-awake-btn");
  await app.waitUntil(() => state.awakePosts.length === 1);
  expect(state.awakePosts[0]).toEqual({ mode: "always" });
  await app.waitFor("tray-awake-btn");
  expect(app.texts().join(" ")).not.toContain("始终开启");

  state.awakeFail = false;
  await app.press("tray-awake-btn");
  await app.waitUntil(() => state.awakePosts.length === 2 && state.awakeMode === "always");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-general");
  await app.waitFor("local-host-controls");
  await app.waitUntil(() => app.texts().join(" ").includes("已生效"));
});

test("the computer Cairn runs on is not called another computer when a local model is added", async () => {
  const { app } = await openHarness();
  await app.waitFor("project-open-p-a");
  await app.keyboard.press("mod+,");
  await app.press("settings-nav-models");
  await app.press("provider-add");
  await app.press("provider-choice-ollama");
  await app.waitFor("local-elsewhere");
  const note = app.texts().find((t) => t.includes("局域网或 Tailscale")) ?? "";
  expect(note).toContain("Studio Mac");
  expect(note).not.toContain("Mac mini");
});
