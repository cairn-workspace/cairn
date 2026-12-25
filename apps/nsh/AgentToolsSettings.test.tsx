import { type App, expect, type OpenOptions, type StubRequest, test } from "nsh/test";
import { summarizeAgentToolPolicies } from "../../packages/shared/src/client-api/index";
import type { AgentToolGroupId, AgentToolsSettings } from "./src/api/settings-and-integrations";
import { STORAGE_KEYS } from "./src/lib/storage-keys";
import { open } from "./test/open-app";

type Network = Exclude<OpenOptions["network"], "live" | null | undefined>;

const INITIAL_GROUPS: Record<AgentToolGroupId, boolean> = {
  "read-settings": true,
  "switch-runtime": true,
  "workspace-ops": true,
  "confirm-actions": false,
};

const INITIAL_SETTINGS: AgentToolsSettings = {
  groups: INITIAL_GROUPS,
  policySummary: summarizeAgentToolPolicies(INITIAL_GROUPS),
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

test("renders ready state in Light mode, expands group operations, toggles via PATCH, and renders single-line safety footnote", async () => {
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
        const nextGroups = { ...current.groups, ...(body.groups ?? {}) };
        current = {
          groups: nextGroups,
          policySummary: summarizeAgentToolPolicies(nextGroups),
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

  expect(app.shows("agent-tools-risk-read-settings")).toBe(false);
  expect(app.shows("agent-tools-risk-switch-runtime")).toBe(false);
  expect(app.shows("agent-tools-risk-workspace-ops")).toBe(false);
  expect(app.shows("agent-tools-risk-confirm-actions")).toBe(true);

  expect(app.shows("agent-tools-safety-block")).toBe(false);
  expect(app.shows("agent-tools-safety-tag-secrets")).toBe(false);
  expect(app.shows("agent-tools-safety-tag-account-deletion")).toBe(false);
  expect(app.shows("agent-tools-safety-tag-billing")).toBe(false);
  expect(app.shows("agent-tools-safety-footnote")).toBe(true);

  expect(app.shows("agent-tools-ops-read-settings")).toBe(false);

  const visibleReady = app.texts().join(" ");
  expect(visibleReady).toContain("已开启 3 / 4");
  expect(visibleReady).toContain("需确认");
  expect(visibleReady).toContain("安全边界");
  expect(visibleReady).not.toContain("低风险");
  expect(visibleReady).not.toContain("始终拦截以保障安全");
  expect(visibleReady).not.toContain("安全拦截");
  expect(visibleReady).not.toContain("127.0.0.1");

  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-ready-zh-light.png`).catch(() => undefined);

  await app.press("agent-tools-expand-read-settings");
  await app.waitFor("agent-tools-ops-read-settings");
  const expandedText = app.texts().join(" ");
  expect(expandedText).toContain("settings.agent-snapshot");
  expect(expandedText).toContain("usage.daily");
  expect(expandedText).toContain("bootstrap.get");

  await app.wait(220);
  await app.screenshot(`${shotDir()}/agent-tools-expanded-zh-light.png`).catch(() => undefined);

  await app.press("agent-tools-expand-read-settings");
  await app.waitUntil(() => !app.shows("agent-tools-ops-read-settings"));

  await app.press("agent-tools-expand-confirm-actions");
  await app.waitFor("agent-tools-ops-confirm-actions");
  const confirmText = app.texts().join(" ");
  expect(confirmText).toContain("todos.delete");
  expect(confirmText).toContain("settings.agent-tools-update");
  expect(confirmText).not.toContain("chief.answer-secret");

  await app.press("agent-tools-expand-confirm-actions");
  await app.waitUntil(() => !app.shows("agent-tools-ops-confirm-actions"));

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

test("visual harness entry renders English ready, expanded, toggled, loading, error, and zh-CN cleanly", async () => {
  const app = await open("./test/agent-tools-settings-entry.tsx", {
    platform: "macos",
    width: 960,
    height: 760,
    colorScheme: "light",
  });

  await app.waitFor("agent-tools-ready");
  const enText = app.texts().join(" ");
  expect(enText).toContain("3 of 4 enabled");
  expect(enText).toContain("Confirm card");
  expect(enText).toContain("Always blocked:");
  expect(enText).not.toContain("Low risk");
  expect(enText).not.toContain("Blocked for safety");
  expect(enText).not.toContain("127.0.0.1");

  await app.wait(150);
  await app.screenshot(`${shotDir()}/agent-tools-entry-ready-en-light.png`).catch(() => undefined);

  await app.press("agent-tools-expand-confirm-actions");
  await app.waitFor("agent-tools-ops-confirm-actions");
  expect(app.texts().join(" ")).toContain("todos.delete");
  await app.wait(220);
  await app.screenshot(`${shotDir()}/agent-tools-entry-expanded-en-light.png`).catch(() => undefined);
  await app.press("agent-tools-expand-confirm-actions");
  await app.waitUntil(() => !app.shows("agent-tools-ops-confirm-actions"));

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
