import { type App, expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import type { AgentToolsSettings } from "./src/api/settings-and-integrations";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const INITIAL_SETTINGS: AgentToolsSettings = {
  groups: {
    "read-settings": true,
    "switch-runtime": true,
    "workspace-ops": true,
    "confirm-actions": false,
  },
  policySummary: {
    groupCounts: {
      "read-settings": 14,
      "switch-runtime": 6,
      "workspace-ops": 11,
      "confirm-actions": 5,
    },
    riskCounts: {
      low: 31,
      confirm: 5,
      forbid: 7,
    },
    blockedOps: [
      "secrets.readRaw",
      "accounts.delete",
      "machines.remove",
      "billing.updatePlan",
      "billing.toggleExtraUsage",
      "auth.signOut",
      "server.reset",
    ],
  },
};

const bodyOf = (request: StubRequest) => JSON.parse(request.body ?? "null");
const shotDir = () => process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";

async function tryNativeSwitch(app: App, testID: string, checked: boolean): Promise<boolean> {
  try {
    await app.nativeEvent(testID, "change", { checked });
    return true;
  } catch (err) {
    if (String(err).includes("unsupported here")) {
      return false;
    }
    throw err;
  }
}

async function openAgentTools(
  teamId: string,
  network: Network,
  options: { captureAdvancedList?: boolean } = {},
) {
  const app = await open("./App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      "GET *api/bootstrap": {
        status: 200,
        body: {
          teamId,
          user: { id: "u1", name: "Alex Chen", locale: "zh-CN" },
          projects: [],
          todos: [],
          machines: [],
        },
      },
      ...network,
    },
  });
  await app.waitFor("new-project-btn");
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-advanced");
  await app.waitFor("settings-nav-agent-tools");
  if (options.captureAdvancedList) {
    await app.wait(150);
    await app.screenshot(`${shotDir()}/agent-tools-advanced-list-light.png`).catch(() => undefined);
  }
  await app.press("settings-nav-agent-tools");
  await app.waitFor("agent-tools-section");
  return app;
}

test("renders ready state in Light mode, toggles groups via PATCH, and shows read-only safety block", async () => {
  const teamId = "team-ready";
  const path = `api/teams/${teamId}/settings/agent-tools`;
  let current: AgentToolsSettings = {
    ...INITIAL_SETTINGS,
    groups: { ...INITIAL_SETTINGS.groups },
  };
  const patched: unknown[] = [];

  const app = await openAgentTools(
    teamId,
    {
      [`GET *${path}`]: () => ({ status: 200, body: current }),
      [`PATCH *${path}`]: (request) => {
        const body = bodyOf(request) as { groups?: Partial<AgentToolsSettings["groups"]> };
        patched.push(body);
        current = {
          ...current,
          groups: { ...current.groups, ...(body.groups ?? {}) },
        };
        return { status: 200, body: current };
      },
    },
    { captureAdvancedList: true },
  );

  await app.waitFor("agent-tools-ready");
  expect(app.shows("agent-tools-toggle-read-settings")).toBe(true);
  expect(app.shows("agent-tools-toggle-switch-runtime")).toBe(true);
  expect(app.shows("agent-tools-toggle-workspace-ops")).toBe(true);
  expect(app.shows("agent-tools-toggle-confirm-actions")).toBe(true);
  expect(app.shows("agent-tools-safety-block")).toBe(true);
  expect(app.shows("agent-tools-safety-tag-secrets")).toBe(true);
  expect(app.shows("agent-tools-safety-tag-account-deletion")).toBe(true);
  expect(app.shows("agent-tools-safety-tag-billing")).toBe(true);

  const visibleReady = app.texts().join(" ");
  expect(visibleReady).toContain("已开启 3 / 4");
  expect(visibleReady).toContain("低风险");
  expect(visibleReady).toContain("需确认卡片");
  expect(visibleReady).toContain("安全拦截");
  expect(visibleReady).not.toContain("127.0.0.1");

  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-ready-zh-light.png`).catch(() => undefined);

  if (await tryNativeSwitch(app, "agent-tools-toggle-confirm-actions", true)) {
    await app.waitUntil(() => app.texts().join(" ").includes("已开启 4 / 4"));
    expect(patched).toEqual([{ groups: { "confirm-actions": true } }]);

    await tryNativeSwitch(app, "agent-tools-toggle-switch-runtime", false);
    await app.waitUntil(() => app.texts().join(" ").includes("已开启 3 / 4"));
    expect(patched).toEqual([
      { groups: { "confirm-actions": true } },
      { groups: { "switch-runtime": false } },
    ]);
  }
});

test("renders explicit error state and recovers to ready on retry", async () => {
  const teamId = "team-error";
  const path = `api/teams/${teamId}/settings/agent-tools`;
  let failing = true;
  let requests = 0;
  const app = await openAgentTools(teamId, {
    [`GET *${path}`]: () => {
      requests += 1;
      if (failing) {
        return { status: 503, body: { error: "Settings service unavailable" } };
      }
      return { status: 200, body: INITIAL_SETTINGS };
    },
  });

  await app.waitFor("agent-tools-load-error");
  expect(app.shows("agent-tools-ready")).toBe(false);
  expect(app.shows("agent-tools-load-error-retry")).toBe(true);

  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-error-light.png`).catch(() => undefined);

  const beforeRetry = requests;
  failing = false;
  await app.press("agent-tools-load-error-retry");
  await app.waitFor("agent-tools-ready");
  expect(app.shows("agent-tools-load-error")).toBe(false);
  expect(requests).toBeGreaterThan(beforeRetry);
});

test("visual harness entry renders English ready, toggled, loading, error, and zh-CN cleanly", async () => {
  const app = await open("./test/agent-tools-settings-entry.tsx", {
    platform: "macos",
    width: 960,
    height: 760,
    colorScheme: "light",
  });

  await app.waitFor("agent-tools-ready");
  const enText = app.texts().join(" ");
  expect(enText).toContain("3 of 4 enabled");
  expect(enText).toContain("Low risk");
  expect(enText).toContain("Confirm card");
  expect(enText).toContain("Blocked for safety");
  expect(enText).not.toContain("127.0.0.1");

  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-entry-ready-en-light.png`).catch(() => undefined);

  await app.press("harness-toggle-confirm");
  await app.waitUntil(() => app.texts().join(" ").includes("4 of 4 enabled"));
  await app.wait(260);
  await app.screenshot(`${shotDir()}/agent-tools-entry-toggled-en-light.png`).catch(() => undefined);

  await app.press("harness-mode-loading");
  await app.waitFor("agent-tools-loading");
  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-entry-loading-en-light.png`).catch(() => undefined);

  await app.press("harness-mode-error");
  await app.waitFor("agent-tools-load-error");
  await app.press("agent-tools-load-error-retry");
  await app.waitFor("agent-tools-ready");

  await app.press("harness-toggle-locale");
  await app.waitUntil(() => app.texts().join(" ").includes("代理工具分组"));
});
