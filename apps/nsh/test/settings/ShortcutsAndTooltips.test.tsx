import { expect, test } from "nsh/test";
import { open } from "../open-app";

const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function snap(app: Awaited<ReturnType<typeof open>>, path: string) {
  try {
    await app.screenshot(path);
  } catch (err) {
    if (!String(err).includes("needs a real platform")) throw err;
  }
}

const BASE_BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: { id: "u1", name: "Alex Chen", displayName: "Alex Chen", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  todos: [
    { id: "t1", projectId: "p1", title: "Audit desktop keyboard shortcuts", status: "running", updatedAt: 1735000000000 },
    { id: "t2", projectId: "p1", title: "Unify NativeTooltip and KeyCaps hover style", status: "waiting", updatedAt: 1735000001000 },
    { id: "t3", projectId: "p1", title: "Verify avatar menu shortcuts sheet entry", status: "idle", updatedAt: 1735000002000 },
  ],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1", chief: {} },
  topModels: { models: [{ provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null }], updatedAt: 1 },
  routingSettings: {
    rules: [{ use: "coordinator", provider: "openai", modelId: "gpt-6-sol", thinkingLevel: null, machineId: null, updatedAt: 1 }],
    ruleIssues: [],
  },
  modelSources: {
    sources: [
      {
        provider: "openai",
        providerLabel: "OpenAI",
        runnable: true,
        models: [{ id: "gpt-6-sol", name: "GPT-6 Sol", thinkingLevels: ["low", "high"] }],
      },
    ],
  },
};

function baseNetwork() {
  return {
    "GET *api/bootstrap": { status: 200, body: BASE_BOOTSTRAP },
    "GET *api/teams/team-demo/projects*": { status: 200, body: BASE_BOOTSTRAP.projects },
    "GET *api/conversations/*": { status: 200, body: { messages: [] } },
    "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
    "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
    "GET *api/teams/team-demo/mcp-connectors": { status: 200, body: { connectors: [] } },
    "GET *data/composio/toolkits.json": { status: 200, body: { toolkits: [] } },
  };
}

test("avatar menu shows unified KeyCaps for Settings and Keyboard Shortcuts and opens ShortcutsSheet", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: baseNetwork(),
  });

  await app.waitFor("open-settings-btn");
  await app.press("open-settings-btn");
  await app.waitFor("account-menu-popover");
  await app.waitFor("account-menu-settings");
  await app.waitFor("account-menu-shortcuts");
  await pause(300);
  await snap(app, "dist/nsh-screenshots/avatar-menu-shortcuts.png");

  await app.press("account-menu-shortcuts").catch((err) => {
    if (!String(err).includes("the window is gone")) throw err;
  });
  await app.waitFor("shortcuts-sheet");
  await app.waitUntil(() =>
    app.texts().some((txt) => txt.includes("放大 / 还原右侧面板") || txt.includes("Expand / restore right panel")),
  );
});

test("ShortcutsSheet displays SSOT shortcuts including right panel expand and runners", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: baseNetwork(),
  });

  await app.waitFor("open-settings-btn");
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await app.waitUntil(() =>
    app.texts().some((txt) => txt.includes("放大 / 还原右侧面板") || txt.includes("Expand / restore right panel")),
  );
  await pause(300);
  await snap(app, "dist/nsh-screenshots/shortcuts-sheet.png");

  await app.press("shortcuts-sheet-close");
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
});

test("desktop shortcuts toggle right panel expand and runners popover", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    colorScheme: "light",
    network: baseNetwork(),
  });

  await app.waitFor("right-toggle-btn");
  await app.keyboard.press("mod+.");
  await app.waitFor("right-expand-btn");

  const before = app.layout("right-panel")!.width;
  await app.keyboard.press("mod+shift+.");
  await app.waitUntil(() => (app.layout("right-panel")?.width ?? 0) > before + 40);
  await pause(300);
  await snap(app, "dist/nsh-screenshots/right-panel-expanded.png");

  await app.keyboard.press("mod+shift+.");
  await app.waitUntil(() => Math.abs((app.layout("right-panel")?.width ?? 0) - before) < 20);

  await app.keyboard.press("mod+shift+e");
  await app.waitFor("place-popover-window");
  await pause(300);
  await app.keyboard.press("escape");
  await app.waitUntil(() => !app.shows("place-popover-window"));
});

test("ShortcutsSheet exposes Restart & Update (⌘R), dedicated footer, and closes on Enter", async () => {
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1280,
    height: 820,
    storage: {
      cairn_onboarding_done: "1",
      cairn_host: JSON.stringify({ url: "https://cairn.example.test", token: "tok-1", name: "MacBook Pro" }),
    },
    network: baseNetwork(),
  });
  await app.waitFor("composer-input");
  await app.keyboard.press("mod+/");
  await app.waitFor("shortcuts-sheet");
  await app.waitFor("shortcuts-sheet-footer");
  expect(app.count("text:重启并更新")).toBeGreaterThan(0);
  await app.keyboard.press("enter");
  await app.waitUntil(() => !app.shows("shortcuts-sheet"));
  await app.press("model-picker-trigger");
  await app.waitFor("model-picker-browser");
  expect(app.count("model-quota-badge-gpt-6-sol")).toBe(0);
  await pause(200);
  await snap(app, "dist/nsh-screenshots/model-picker-no-quota.png");
});
