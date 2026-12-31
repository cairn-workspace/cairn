import { mount, signal, Text, untracked, View, windowSize } from "nsh";
import { Window } from "nsh/desktop";
import { ModelsSection } from "../../src/features/settings/ModelsSection";
import { setLocale } from "../../src/i18n";
import { currentPlatformOs } from "../../src/lib/platform/index";
import {
  ALL_SETTINGS_NAV_ITEMS,
  PRIMARY_NAV_ITEMS,
  ADVANCED_NAV_ITEM,
} from "../../src/lib/settings-nav";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { settingsLayoutMetrics } from "../../src/lib/window-layout";
import { appZoom, bootstrapData } from "../../src/store/app-store";
import { loadLanguage } from "../../src/store/app-store/language";
import { PopoverRoot } from "../../src/ui/anchored-popover";
import { TooltipZoom } from "../../src/ui/native-tooltip";
import { NavHistoryPill, SettingsIconBadge } from "../../src/ui/primitives";
import { FILL, SIDEBAR_GROUND, WINDOW_BACKDROP } from "../../src/ui/surface-tokens";
import { desktopWindowTitleBar, TopBar, TopBarScroll } from "../../src/ui/top-bar";

const NOW = Date.now() - 120_000;

export const MODELS_HARNESS_BOOTSTRAP = {
  teamId: "team-demo",
  user: { id: "u1", name: "Alex Chen", email: "alex@tail-demo.example.com", locale: "zh" },
  projects: [{ id: "p1", name: "cairn", baseBranch: "main" }],
  todos: [],
  chiefThreads: [{ id: "coord-1", projectId: null, title: "Coordinator" }],
  coordinatorChief: { threadId: "coord-1" },
  machines: [
    {
      id: "m-mac",
      name: "Mac",
      hostname: "studio-mac.tail-demo.example.com",
      kind: "local",
      online: true,
      latestCliVersion: "0.2.3",
      capabilities: {
        osPlatform: "darwin",
        arch: "arm64",
        accounts: {
          antigravity: {
            activeAccountId: "acct-1",
            accounts: [
              {
                id: "acct-1",
                label: "xmon579@gmail.com",
                plan: "Google AI Pro",
                state: "signed-in",
                paused: false,
                usage: {
                  updatedAt: NOW,
                  windows: [
                    { name: "Gemini · 5h", usedPercent: 34.6, resetsAt: new Date(Date.now() + 3.5 * 3600_000).toISOString() },
                    { name: "Gemini · 7d", usedPercent: 55.9, resetsAt: new Date(Date.now() + 54 * 3600_000).toISOString() },
                  ],
                },
              },
              {
                id: "acct-2",
                label: "xiemom234@gmail.com",
                plan: "Google AI Pro",
                state: "signed-in",
                paused: false,
                usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 7.4 }, { name: "Gemini · 7d", usedPercent: 0 }] },
              },
              {
                id: "acct-3",
                label: "karine521521@gmail.com",
                plan: "Google AI Pro",
                state: "signed-in",
                paused: false,
                usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 100, resetsAt: new Date(Date.now() + 5 * 3600_000).toISOString() }, { name: "Gemini · 7d", usedPercent: 0.7 }] },
              },
              {
                id: "acct-4",
                label: "xmon230@gmail.com",
                plan: "Google AI Pro",
                state: "signed-in",
                paused: false,
                usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 18 }, { name: "Gemini · 7d", usedPercent: 22 }] },
              },
              {
                id: "acct-5",
                label: "xmon267@gmail.com",
                plan: "Google AI Ultra",
                state: "signed-in",
                paused: false,
                usage: { updatedAt: NOW, windows: [{ name: "Gemini · 5h", usedPercent: 12 }, { name: "Gemini · 7d", usedPercent: 8 }] },
              },
            ],
          },
        },
      },
    },
  ],
  modelSources: {
    sources: [
      {
        runtime: "antigravity",
        machineId: "m-mac",
        installed: true,
        models: [
          { id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)" },
          { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
        ],
      },
    ],
  },
  routingSettings: { rules: [], ruleIssues: [] },
};

export function ModelsSizeHarness() {
  setLocale("zh-CN");
  if (!bootstrapData()) {
    bootstrapData.set(MODELS_HARNESS_BOOTSTRAP as never);
  }
  if (typeof localStorage !== "undefined") {
    localStorage.setItem(STORAGE_KEYS.APPEARANCE, "light");
  }
  const size = signal({ width: windowSize().width || 960, height: windowSize().height || 720 });
  const layout = () => settingsLayoutMetrics(size().width);
  const title = ALL_SETTINGS_NAV_ITEMS.find((s) => s.id === "models")?.label ?? "模型与账号";
  const nav = [...PRIMARY_NAV_ITEMS, ADVANCED_NAV_ITEM];

  return (
    <Window
      id="main"
      open
      title={title}
      defaultSize={{ width: windowSize().width || 960, height: windowSize().height || 720 }}
      minSize={{ width: 520, height: 400 }}
      backdrop={WINDOW_BACKDROP}
      titleBar={desktopWindowTitleBar(currentPlatformOs())}
    >
      <TooltipZoom.Provider value={appZoom}>
        <PopoverRoot>
          <View
            testID="models-harness-root"
            class="flex-1 flex-row bg-background"
            onLayout={(e) => {
              const w = Math.round(e.bounds.size.width);
              const h = Math.round(e.bounds.size.height);
              const prev = untracked(size);
              if ((w > 0 && w !== prev.width) || (h > 0 && h !== prev.height)) size.set({ width: w, height: h });
            }}
          >
            <View
              style={{ width: layout().sidebarWidth }}
              class={`${SIDEBAR_GROUND} border-r-[0.5px] border-sidebar-border shrink-0`}
            >
              <TopBar />
              <TopBarScroll surface="translucent" contentClass="px-2.5 pb-4 gap-0.5">
                <Each of={nav} key={(s) => s.id}>
                  {(sec) => (
                    <View
                      style={{ borderCurve: "continuous" }}
                      class={`h-8 flex-row items-center gap-2.5 rounded-[9px] px-2 ${sec().id === "models" ? FILL.selected : ""}`}
                    >
                      <SettingsIconBadge icon={sec().icon} size={22} />
                      <Text class="text-[13px] text-foreground">{sec().label}</Text>
                    </View>
                  )}
                </Each>
              </TopBarScroll>
            </View>

            <View class="flex-1 min-w-0 bg-background">
              <TopBar>
                <View class="h-full w-full items-center">
                  <View
                    testID="harness-topbar-content"
                    class={`flex-1 flex-row items-center gap-3 max-w-[1600px] w-full self-center ${layout().compact ? "px-3.5" : size().width < 760 ? "px-5" : size().width < 1200 ? "px-6" : "px-8"}`}
                  >
                    <NavHistoryPill canBack={false} canForward={false} onBack={() => {}} onForward={() => {}} />
                    <Text class="text-[15px] font-medium text-foreground">{title}</Text>
                  </View>
                </View>
              </TopBar>
              <TopBarScroll
                testID="harness-settings-page"
                surface="background"
                contentClass={layout().contentPaddingClass.replace(/\bpb-(?:6|7|8)\b/, "pb-4")}
              >
                <ModelsSection viewportHeight={size().height} />
              </TopBarScroll>
            </View>
          </View>
        </PopoverRoot>
      </TooltipZoom.Provider>
    </Window>
  );
}

await loadLanguage();
mount(ModelsSizeHarness);
