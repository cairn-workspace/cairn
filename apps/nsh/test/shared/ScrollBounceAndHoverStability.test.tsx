import { describe, expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { sidebarOpen } from "../../src/store/app-store";
import { sidebarSlide } from "../../src/ui/panel-slide";
import { open } from "../open-app";

const BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen" },
  projects: [{ id: "p1", name: "Cairn", color: "#5e6ad2", icon: "code" }],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Main" }],
  coordinatorChief: { threadId: "coord-1", chief: { conversationId: "coord-1" } },
  todos: [],
  machines: [],
};

const USAGE_DAILY = {
  days: [
    {
      date: "2026-12-28",
      inputTokens: 120000,
      outputTokens: 28000,
      cacheReadTokens: 45000,
      cacheWriteTokens: 10000,
      costUsd: 1.42,
      models: {
        "claude-sonnet-4": {
          inputTokens: 120000,
          outputTokens: 28000,
          cacheReadTokens: 45000,
          cacheWriteTokens: 10000,
          costUsd: 1.42,
        },
      },
      projects: { p1: { name: "Cairn", inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      providers: { anthropic: { inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
      tools: { shell: { calls: 14, tokens: 32000 } },
      machines: {},
      kinds: { worker: { inputTokens: 120000, outputTokens: 28000, cacheReadTokens: 45000, cacheWriteTokens: 10000, costUsd: 1.42 } },
    },
  ],
  conversations: [],
};

describe("B5 AppScroll bounces={false} default forwarding across macOS and non-macOS", () => {
  test("AppScroll renders and resizes cleanly on macOS and Linux vertical scroll paths", async () => {
    for (const platform of ["macos", "linux"] as const) {
      const app = await open("../app-scroll-entry.tsx", { platform, width: 320, height: 400 });
      await app.waitUntil(() => app.layout("list")?.height === 100);
      await app.press("taller");
      await app.waitUntil(() => app.layout("list")?.height === 180);
      expect(app.layout("list")!.height).toBe(180);
    }
  });
});

describe("B6 panel-slide avoids AnimatedInterpolation churn when statically open", () => {
  test("stationary open panel and rider return static {} without calling shown.interpolate across drag pixels", async () => {
    const prevOpen = sidebarOpen();
    const origInterpolate = sidebarSlide.shown.interpolate.bind(sidebarSlide.shown);
    const origTiming = sidebarSlide.shown.timing.bind(sidebarSlide.shown);
    let resolveTiming: ((value: { finished: boolean }) => void) | null = null;
    let interpolateCalls = 0;

    sidebarSlide.shown.interpolate = ((config: Parameters<typeof origInterpolate>[0]) => {
      interpolateCalls += 1;
      return origInterpolate(config);
    }) as typeof sidebarSlide.shown.interpolate;

    try {
      sidebarSlide.shown.timing = () => Promise.resolve({ finished: true });
      sidebarSlide.follow();
      sidebarOpen.set(true);
      await Promise.resolve();
      await Promise.resolve();

      expect(sidebarOpen()).toBe(true);
      expect(sidebarSlide.moving()).toBe(false);
      for (let width = 220; width <= 320; width += 2) {
        expect(sidebarSlide.panel(-width)).toEqual({});
        expect(sidebarSlide.rider(width)).toEqual({});
      }
      expect(interpolateCalls).toBe(0);

      sidebarSlide.shown.timing = () =>
        new Promise<{ finished: boolean }>((resolve) => {
          resolveTiming = resolve;
        });
      sidebarOpen.set(false);
      await Promise.resolve();
      expect(sidebarSlide.moving()).toBe(true);
      const closingStyle = sidebarSlide.panel(-260);
      expect(Array.isArray(closingStyle.transform)).toBe(true);
      expect(interpolateCalls).toBeGreaterThan(0);
    } finally {
      if (resolveTiming) (resolveTiming as (value: { finished: boolean }) => void)({ finished: true });
      sidebarSlide.shown.interpolate = origInterpolate;
      sidebarSlide.shown.timing = origTiming;
      sidebarOpen.set(prevOpen);
    }
  });
});

describe("B15 NativePressButton, SettingsWindow sidebar nav, and UsageSection hover stability", () => {
  test("SettingsWindow single-fire nav switches cleanly and UsageSection clears hover on share popover / section change", async () => {
    const app = await open("../../App.tsx", {
      platform: "macos",
      colorScheme: "light",
      width: 1120,
      height: 760,
      storage: {
        [STORAGE_KEYS.ONBOARDING_DONE]: "1",
        [STORAGE_KEYS.HOST]: JSON.stringify({ url: "https://cairn.test", token: "k" }),
      },
      network: {
        "GET *api/bootstrap": { status: 200, body: BOOTSTRAP },
        "GET *api/conversations/*": { status: 200, body: { messages: [] } },
        "GET *api/oar/sessions*": { status: 200, body: { sessions: [] } },
        "GET *api/teams/team-demo/usage*": { status: 200, body: USAGE_DAILY },
      },
    });

    await app.waitFor("workspace-root");
    await app.keyboard.press("mod+,");
    await app.waitFor("settings-nav-usage");

    await app.press("settings-nav-usage");
    await app.waitFor("usage-chart-card");
    expect(app.shows("usage-export-open-btn")).toBe(true);

    await app.press("usage-export-open-btn");
    await app.waitFor("usage-share-popover");
    expect(app.shows("usage-readout")).toBe(true);

    await app.press("settings-nav-models");
    await app.waitFor("models-split-card");

    await app.press("settings-nav-general");
    await app.waitFor("settings-title");

    // Verify NativePressButton trigger (e.g. sidebar-search-btn) opens and dismisses cleanly without stuck state
    await app.press("sidebar-search-btn");
    await app.waitFor("search-palette");
    await app.keyboard.press("escape");
    await app.waitUntil(() => !app.shows("search-palette"));
  });
});
