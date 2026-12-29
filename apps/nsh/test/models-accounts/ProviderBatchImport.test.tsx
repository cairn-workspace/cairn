import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";

const BASE_BOOTSTRAP = {
  teamId: "team-demo",
  githubLogin: "octocat",
  user: {
    id: "u1",
    name: "Ada Lovelace",
    displayName: "Ada Lovelace",
  },
  projects: [{ id: "p1", name: "Cairn", icon: "globe", color: null }],
  chiefThreads: [{ id: "c1", projectId: null, title: "Main" }],
  todos: [],
  machines: [{ id: "m1", name: "MacBook Pro", kind: "local", online: true }],
  providers: { providers: [] },
};

const SAMPLE_ENV = [
  "ANTHROPIC_API_KEY=sk-ant-aaaaaaaaaaaa7890",
  "OPENAI_API_KEY=sk-proj-aaaaaaaaaaaa7890",
  "gsk_aaaaaaaaaaaa7890",
  "MY_KEY=your-api-key-here",
].join("\n");

const MOCK_RESPONSE = {
  items: [
    {
      line: 1,
      envKey: "ANTHROPIC_API_KEY",
      maskedKey: "sk-ant-…7890",
      vendor: "anthropic",
      label: "Anthropic",
      status: "added",
      providerId: "anthropic",
      reason: null,
    },
    {
      line: 2,
      envKey: "OPENAI_API_KEY",
      maskedKey: "sk-proj…7890",
      vendor: "openai",
      label: "OpenAI",
      status: "duplicate",
      providerId: "openai",
      reason: "Already configured",
    },
    {
      line: 3,
      envKey: null,
      maskedKey: "gsk_gro…7890",
      vendor: "groq",
      label: "Groq",
      status: "added",
      providerId: "groq",
      reason: null,
    },
    {
      line: 4,
      envKey: "MY_KEY",
      maskedKey: "your-ap…here",
      vendor: null,
      label: null,
      status: "invalid",
      providerId: null,
      reason: "Placeholder API key",
    },
  ],
  summary: { total: 4, added: 2, duplicate: 1, invalid: 1 },
};

async function openBatchImportSheet(options: {
  colorScheme: "light" | "dark";
  platform?: "macos" | "windows";
  onBatchPost?: (body: Record<string, unknown>) => void;
  onBatchRequest?: (
    body: Record<string, unknown>,
  ) => { status: number; delay?: number; body: unknown };
  onPlatformDetected?: (emulatedWindows: boolean) => void;
}) {
  const app = await open("../../App.tsx", {
    platform: options.platform ?? "macos",
    width: 1280,
    height: 820,
    colorScheme: options.colorScheme,
    storage: {
      [STORAGE_KEYS.LEGACY_ONBOARDED]: "1",
      ...(options.colorScheme === "dark" ? { [STORAGE_KEYS.APPEARANCE]: "dark" } : {}),
    },
    network: {
      "GET *api/bootstrap": { status: 200, body: BASE_BOOTSTRAP },
      "GET *api/teams/team-demo/projects*": { status: 200, body: BASE_BOOTSTRAP.projects },
      "GET *messages*": { status: 200, body: { messages: [] } },
      "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
      "GET *api/usage*": { status: 200, body: { days: [], totals: { input: 0, output: 0, costUsd: 0 } } },
      "POST *api/teams/team-demo/providers/batch-import": (req: { body?: unknown }) => {
        const parsed = JSON.parse(String(req.body)) as Record<string, unknown>;
        options.onBatchPost?.(parsed);
        if (options.onBatchRequest) return options.onBatchRequest(parsed);
        return { status: 200, body: MOCK_RESPONSE };
      },
    },
  });
  await app.waitFor("project-row-p1");
  options.onPlatformDetected?.((app.layout("sidebar-collapse-btn")?.x ?? 99) <= 20);
  await app.keyboard.press("mod+,");
  await app.waitFor("settings-window");
  await app.press("settings-nav-models");
  await app.waitFor("provider-add");
  await app.press("provider-add");
  await app.waitFor("provider-sheet");
  await app.press("provider-choice-api");
  await app.waitFor("provider-api-mode-batch");
  await app.press("provider-api-mode-batch");
  await app.waitFor("provider-batch-input");
  return app;
}

test("batch paste import previews vendors, posts to batch-import API, and renders per-line results (light mode)", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  let received: Record<string, unknown> | null = null;
  const app = await openBatchImportSheet({
    colorScheme: "light",
    onBatchPost: (body) => {
      received = body;
    },
  });

  await app.type("provider-batch-input", SAMPLE_ENV);
  await app.waitFor("provider-batch-preview-summary");
  expect(app.shows("已识别 4 行 · 3 个可导入 · 1 个无效")).toBe(true);
  await app.screenshot(`${shotDir}/01-batch-preview-light.png`).catch(() => undefined);

  await app.press("provider-batch-submit");
  await app.waitFor("provider-batch-results");
  expect(received).toEqual({ rawText: SAMPLE_ENV, validate: true });
  expect(app.shows("已添加 2 · 重复 1 · 无效 1")).toBe(true);
  expect(app.shows("provider-batch-result-1")).toBe(true);
  expect(app.shows("provider-batch-result-2")).toBe(true);
  expect(app.shows("provider-batch-result-3")).toBe(true);
  expect(app.shows("provider-batch-result-4")).toBe(true);
  await app.screenshot(`${shotDir}/02-batch-results-light.png`).catch(() => undefined);

  await app.press("provider-batch-done");
  await app.waitUntil(() => !app.shows("provider-sheet"));
});

test("batch paste import renders localized ZH-CN results in dark mode", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  const app = await openBatchImportSheet({
    colorScheme: "dark",
  });

  await app.type("provider-batch-input", SAMPLE_ENV);
  await app.waitFor("provider-batch-preview-summary");
  expect(app.shows("已识别 4 行 · 3 个可导入 · 1 个无效")).toBe(true);

  await app.press("provider-batch-submit");
  await app.waitFor("provider-batch-results");
  expect(app.shows("已添加 2 · 重复 1 · 无效 1")).toBe(true);
  await app.screenshot(`${shotDir}/03-batch-results-dark.png`).catch(() => undefined);
});

test("batch paste import disables inputs while pending and recovers via inline error retry", async () => {
  const shotDir = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
  let attempts = 0;
  const app = await openBatchImportSheet({
    colorScheme: "light",
    onBatchRequest: () => {
      attempts += 1;
      if (attempts === 1) {
        return {
          status: 500,
          delay: 1400,
          body: { error: "Upstream validation service unavailable" },
        };
      }
      return { status: 200, body: MOCK_RESPONSE };
    },
  });

  await app.type("provider-batch-input", SAMPLE_ENV);
  await app.waitFor("provider-batch-preview-summary");
  expect(app.enabled("provider-batch-input")).toBe(true);
  expect(app.enabled("provider-batch-validate")).toBe(true);

  await app.press("provider-batch-submit");
  await app.waitFor("provider-batch-feedback-pending");
  expect(app.enabled("provider-batch-input")).toBe(false);
  expect(app.enabled("provider-batch-submit")).toBe(false);
  await app.screenshot(`${shotDir}/04-batch-pending-light.png`).catch(() => undefined);

  await app.waitFor("provider-batch-feedback-error", { timeout: 10000 });
  expect(app.shows("provider-batch-feedback-error-retry")).toBe(true);
  expect(app.shows("provider-batch-results")).toBe(false);
  expect(app.enabled("provider-batch-input")).toBe(true);
  expect(app.enabled("provider-batch-validate")).toBe(true);
  expect(app.value("provider-batch-input")).toBe(SAMPLE_ENV);
  await app.screenshot(`${shotDir}/05-batch-error-retry-light.png`).catch(() => undefined);

  await app.press("provider-batch-feedback-error-retry");
  await app.waitFor("provider-batch-results");
  expect(attempts).toBe(2);
  expect(app.shows("provider-batch-feedback-error")).toBe(false);
  expect(app.shows("已添加 2 · 重复 1 · 无效 1")).toBe(true);
});

test("batch paste import disables DrawnSwitch validate toggle while pending", async () => {
  let emulatedWindows = false;
  const requests: Record<string, unknown>[] = [];
  const app = await openBatchImportSheet({
    colorScheme: "light",
    platform: "windows",
    onPlatformDetected: (isWin) => {
      emulatedWindows = isWin;
    },
    onBatchRequest: (body) => {
      requests.push(body);
      if (requests.length === 1) {
        return {
          status: 500,
          delay: 800,
          body: { error: "Temporary failure" },
        };
      }
      return { status: 200, body: MOCK_RESPONSE };
    },
  });

  await app.type("provider-batch-input", SAMPLE_ENV);
  await app.waitFor("provider-batch-preview-summary");
  expect(app.enabled("provider-batch-validate")).toBe(true);

  await app.press("provider-batch-submit");
  await app.waitFor("provider-batch-feedback-pending");
  expect(app.enabled("provider-batch-input")).toBe(false);
  if (emulatedWindows) {
    expect(app.enabled("provider-batch-validate")).toBe(false);
  } else {
    let toggleable = true;
    try {
      await app.press("provider-batch-validate");
    } catch {
      toggleable = false;
    }
    expect(toggleable).toBe(false);
  }

  await app.waitFor("provider-batch-feedback-error", { timeout: 10000 });
  expect(app.enabled("provider-batch-validate")).toBe(true);
  await app.press("provider-batch-feedback-error-retry");
  await app.waitFor("provider-batch-results");
  expect(requests).toHaveLength(2);
  expect(requests[1]?.validate).toBe(true);
});
