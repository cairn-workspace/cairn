import {
  type CanvasRenderingContext2D,
  Canvas,
  cleanup,
  colorScheme,
  computed,
  effect,
  keymap,
  lifecycle,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  WebView,
  type WebViewRef,
} from "nsh";
import { Button, Input } from "nsh/base";
import { sendBrowserAction } from "../../api/cairn-client";
import type { CairnMachine } from "../../api/types";
import { t } from "../../i18n";
import { animateStageTransition } from "../../lib/animate-layout";
import { actLasts, flightLasts, paintPointer, POINTER_ACTS, type PointerAct } from "../../lib/cairn-pointer";
import {
  browserTabTitle,
  type BrowserTabItem,
  isBlankBrowserUrl,
  normalizeBrowserTabs,
  normalizeBrowserUrl,
} from "../../lib/computer-control";
import { buildComputerViewerHtml } from "../../lib/computer-viewer-html";
import { clamp, mix } from "../../lib/curves";
import { deviceName } from "../../lib/format";
import { isSelfMachine } from "../../lib/machine-surfaces";
import { panelHandleDragging } from "../../lib/panel-resize";
import { SHORTCUTS } from "../../lib/shortcuts";
import { takeoverClock } from "../../lib/takeover-clock";
import {
  computeComputerStage,
  paintTakeover,
  pointerHome,
  type Stage,
} from "../../lib/takeover-motion";
import { bootstrapData, errorText, hostConfig } from "../../store/app-store/state";
import { computers, computerScreenSessions, connectComputer, disconnectComputer, rightExpanded, selfMachineId } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { GlassFill } from "../../ui/glass-fill";
import { Icon, MachineMark } from "../../ui/icons";
import { MenuButton } from "../../ui/menu-button";
import { NativeTooltip } from "../../ui/native-tooltip";
import { GlassCircleButton, GlassIconButton, GlassPillGroup, glassCapsuleStyle } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { Spinner } from "../../ui/loading";
import { DOT_VIEWPORT_GROUND, DOT_VIEWPORT_SHADOW, FILL, SURFACE_PRESETS, surfaceShellClass, TAKEOVER_COLORS } from "../../ui/surface-tokens";

const SCREEN_RATIO = 1.6;
const FULL_POINTER_FROM = 820;
const SMALLEST_POINTER = 0.7;

const LANDS_FIRST: ReadonlySet<PointerAct> = new Set(["click", "drag"]);

interface Flight {
  from: { x: number; y: number };
  to: { x: number; y: number };
  at: number;
  lasts: number;
  act: PointerAct;
}

export function ComputerLive(props: {
  computerId: string;
  initialControl?: boolean;
  active?: boolean;
  machines?: readonly CairnMachine[];
  activeMachineId?: string | null;
  onSelectMachine?: (machineId: string) => void;
}) {
  const session = () => computerScreenSessions()[props.computerId];
  const asked = signal<boolean | null>(null);
  const controlAction = useFallibleAction<"control">({ resetOn: () => props.computerId });
  const navAction = useFallibleAction<"back" | "forward" | "reload" | "open" | "tab_new" | "tab_select" | "tab_close">({ resetOn: () => props.computerId });
  const lastControlTarget = signal<boolean | null>(null);
  const controlling = computed(() => asked() ?? Boolean(session()?.leaseId));
  const failure = signal<string | null>(null);
  const ratio = signal(SCREEN_RATIO);
  const computer = () => computers().find((c) => c.id === props.computerId);
  const isBrowser = () => computer()?.kind === "browser";
  const initialUrl = untracked(() => computer()?.activity?.url ?? "");
  const browserUrl = signal(initialUrl);
  const urlDraft = signal(initialUrl);
  const urlFocused = signal(false);
  const navigating = signal(false);
  const pendingHost = signal("");
  let navTimeout: ReturnType<typeof setTimeout> | null = null;
  const browserTabs = signal<BrowserTabItem[]>([
    {
      id: "t1",
      url: initialUrl,
      title: browserTabTitle({ url: initialUrl }, t("computerLive.untitledTab")),
      active: true,
    },
  ]);
  let tabCounter = 1;
  let prevExpanded: boolean | null = null;
  const toolbarWidth = signal(420);
  const compactBar = () => toolbarWidth() < 480;

  const setNavBusy = (active: boolean, hostLabel = "") => {
    if (navTimeout) {
      clearTimeout(navTimeout);
      navTimeout = null;
    }
    navigating.set(active);
    if (active) {
      pendingHost.set(hostLabel);
      page?.injectJavaScript("window.cairnNavigating && window.cairnNavigating(true)");
      navTimeout = setTimeout(() => {
        navTimeout = null;
        navigating.set(false);
        pendingHost.set("");
        page?.injectJavaScript("window.cairnNavigating && window.cairnNavigating(false)");
      }, 3500);
    } else {
      pendingHost.set("");
      page?.injectJavaScript("window.cairnNavigating && window.cairnNavigating(false)");
    }
  };

  const machineList = () => props.machines ?? [];
  const activeMachine = () => {
    const id = props.activeMachineId ?? computer()?.machine?.id ?? null;
    return machineList().find((m) => m.id === id) ?? null;
  };
  const machinePageHint = (machineId: string): string => {
    const record = computers().find(
      (c) => c.kind === "browser" && c.state === "running" && c.machine?.id === machineId,
    );
    const rawUrl = record?.activity?.url ?? "";
    if (!rawUrl || isBlankBrowserUrl(rawUrl)) return "";
    try {
      return new URL(rawUrl).hostname;
    } catch {
      return "";
    }
  };
  const shouldShowBlankOverlay = computed(
    () => isBrowser() && !controlling() && isBlankBrowserUrl(browserUrl()),
  );

  let prevBlankShown: boolean | null = null;
  effect(() => {
    const show = shouldShowBlankOverlay();
    if (prevBlankShown !== null && prevBlankShown !== show) {
      animateStageTransition("fade");
    }
    prevBlankShown = show;
  });

  let lastComputerId = untracked(() => props.computerId);
  effect(() => {
    const nextId = props.computerId;
    if (nextId === lastComputerId) return;
    lastComputerId = nextId;
    untracked(() => {
      const nextUrl = computer()?.activity?.url ?? "";
      setNavBusy(false);
      browserUrl.set(nextUrl);
      urlDraft.set(isBlankBrowserUrl(nextUrl) ? "" : nextUrl);
      urlFocused.set(false);
      tabCounter = 1;
      browserTabs.set([
        {
          id: "t1",
          url: nextUrl,
          title: browserTabTitle({ url: nextUrl }, t("computerLive.untitledTab")),
          active: true,
        },
      ]);
      shownUrl = "";
    });
  });

  effect(() => {
    const expanded = rightExpanded();
    const dragging = panelHandleDragging();
    if (prevExpanded !== null && prevExpanded !== expanded && !dragging && !reduceMotion()) {
      animateStageTransition("expand");
    }
    prevExpanded = expanded;
  });

  const prepareSwap = () => {
    page?.injectJavaScript("window.cairnPrepareSwap && window.cairnPrepareSwap()");
  };

  const connect = () => {
    failure.set(null);
    return connectComputer(props.computerId, Boolean(props.initialControl), { source: "mount" }).catch((err) => void failure.set(errorText(err)));
  };
  untracked(() => void connect());
  const mounted = untracked(() => props.computerId);
  cleanup(() => {
    if (navTimeout) clearTimeout(navTimeout);
    disconnectComputer(mounted);
  });
  effect(() => {
    if (props.active !== false) return;
    untracked(() => {
      if (Boolean(session()?.leaseId) || asked() === true) {
        prepareSwap();
        void connectComputer(props.computerId, false, { source: "deactivate" }).catch(() => {});
      }
    });
  });
  effect(() => {
    const activityUrl = computer()?.activity?.url ?? "";
    if (!activityUrl) return;
    untracked(() => {
      if (isBlankBrowserUrl(browserUrl())) {
        browserUrl.set(activityUrl);
        if (!urlFocused()) urlDraft.set(activityUrl);
      }
    });
  });
  const pane = signal({ width: 420, height: 680 });
  const capsuleWidth = signal(132);
  const bottomReserve = () => (rightExpanded() ? 52 : 0);
  const stage = computed<Stage>(() =>
    computeComputerStage(pane().width, pane().height, ratio(), {
      bottomReserve: bottomReserve(),
      seatWidth: capsuleWidth(),
      seatHeight: 36,
    }),
  );
  const stageForRoom = (room: { width: number; height: number }): Stage =>
    room.width > 0 && room.height > 0
      ? computeComputerStage(room.width, room.height, ratio(), {
          bottomReserve: bottomReserve(),
          seatWidth: capsuleWidth(),
          seatHeight: 36,
        })
      : stage();
  const palette = () => TAKEOVER_COLORS[colorScheme() === "dark" ? "dark" : "light"];

  let page: WebViewRef | undefined;
  let shownUrl = "";
  const viewerSession = () => {
    const now = session();
    return now && { wsUrl: now.wsUrl, wsProtocols: now.info.wsProtocols, interactive: Boolean(now.leaseId), acts: now.acts };
  };
  const firstPage = () =>
    untracked(() => {
      const first = viewerSession();
      if (!first) return "";
      shownUrl = first.wsUrl;
      return buildComputerViewerHtml({
        ...first,
        kind: untracked(computer)?.kind === "browser" ? "browser" : "desktop",
        title: untracked(computer)?.machine?.name ?? "",
      });
    });
  effect(() => {
    const now = viewerSession();
    if (!now || !page || now.wsUrl === shownUrl) return;
    shownUrl = now.wsUrl;
    page.injectJavaScript(`window.cairnSession(${JSON.stringify(now).replace(/</g, "\\u003c")})`);
  });
  const reconnect = async () => {
    if (controlAction.pending() || asked() !== null) return;
    try {
      await connectComputer(props.computerId, Boolean(session()?.leaseId), { source: "reconnect" });
    } catch (err) {
      page?.injectJavaScript(`window.cairnFailed(${JSON.stringify(errorText(err)).replace(/</g, "\\u003c")})`);
    }
  };
  const onViewerMessage = (data: unknown) => {
    const message = JSON.parse(String(data)) as {
      type: string;
      width?: number;
      height?: number;
      act?: string;
      x?: number;
      y?: number;
      url?: string;
      title?: string;
      tabs?: unknown;
    };
    if (message.type === "reconnect") void reconnect();
    if (message.type === "frame") {
      setNavBusy(false);
      if (message.width && message.height) ratio.set(message.width / message.height);
    }
    if (message.type === "size" && message.width && message.height) {
      ratio.set(message.width / message.height);
    }
    if (message.type === "tabs") {
      const nextTabs = normalizeBrowserTabs(message.tabs, t("computerLive.untitledTab"));
      if (nextTabs.length > 0) {
        browserTabs.set(nextTabs);
        const activeTab = nextTabs.find((tab) => tab.active) ?? nextTabs[0]!;
        if (activeTab.url) {
          browserUrl.set(activeTab.url);
          if (!untracked(urlFocused)) urlDraft.set(isBlankBrowserUrl(activeTab.url) ? "" : activeTab.url);
        }
      }
    }
    if (message.type === "url" && typeof message.url === "string") {
      browserUrl.set(message.url);
      if (!untracked(urlFocused)) urlDraft.set(isBlankBrowserUrl(message.url) ? "" : message.url);
      if (!isBlankBrowserUrl(message.url)) setNavBusy(false);
      browserTabs.update((tabs) => {
        if (tabs.length === 0) {
          return [{ id: "t1", url: message.url!, title: browserTabTitle({ title: message.title, url: message.url }, t("computerLive.untitledTab")), active: true }];
        }
        return tabs.map((tab) =>
          tab.active
            ? { ...tab, url: message.url!, title: browserTabTitle({ title: message.title, url: message.url }, t("computerLive.untitledTab")) }
            : tab,
        );
      });
    }
    const act = POINTER_ACTS.find((known) => known === message.act);
    if (message.type === "act" && act) follow(act, message.x === undefined || message.y === undefined ? null : { x: clamp(message.x), y: clamp(message.y) });
  };

  const runNav = (
    action: "back" | "forward" | "reload" | "open" | "tab_new" | "tab_select" | "tab_close",
    rawUrl?: string,
    target?: string,
  ) => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    if (!host || !teamId) return;
    let url: string | undefined;
    if (action === "open") {
      const normalized = normalizeBrowserUrl(rawUrl ?? urlDraft());
      if (!normalized) {
        void navAction.run(async () => ({ ok: false, error: t("computerLive.invalidUrl") }), {
          key: "open",
          fallbackError: t("computerLive.invalidUrl"),
        });
        return;
      }
      url = normalized;
    }
    if (action === "open" || action === "reload" || action === "tab_select") {
      let hostLabel = "";
      if (url) {
        try {
          hostLabel = new URL(url).hostname;
        } catch {
          hostLabel = url;
        }
      }
      setNavBusy(true, hostLabel);
    }
    void navAction.run(
      async () => {
        const body: { action: typeof action; url?: string; target?: string } = { action };
        if (url) body.url = url;
        if (target) body.target = target;
        await sendBrowserAction(host, teamId, props.computerId, body);
        if (action === "open" && url) {
          browserUrl.set(url);
          urlDraft.set(url);
          browserTabs.update((tabs) =>
            tabs.map((tab) =>
              tab.active
                ? { ...tab, url, title: browserTabTitle({ url }, t("computerLive.untitledTab")) }
                : tab,
            ),
          );
        } else if (action === "tab_new") {
          setNavBusy(false);
          const nextId = `t${++tabCounter}`;
          browserUrl.set("");
          urlDraft.set("");
          browserTabs.update((tabs) => [
            ...tabs.map((tab) => ({ ...tab, active: false })),
            {
              id: nextId,
              url: "",
              title: t("computerLive.untitledTab"),
              active: true,
            },
          ]);
        } else if (action === "tab_select" && target) {
          const picked = untracked(browserTabs).find((tab) => tab.id === target);
          browserTabs.update((tabs) => tabs.map((tab) => ({ ...tab, active: tab.id === target })));
          if (picked) {
            browserUrl.set(picked.url);
            urlDraft.set(isBlankBrowserUrl(picked.url) ? "" : picked.url);
            if (isBlankBrowserUrl(picked.url)) setNavBusy(false);
          }
        } else if (action === "tab_close" && target) {
          const prev = untracked(browserTabs);
          if (prev.length > 1) {
            const idx = prev.findIndex((tab) => tab.id === target);
            const remaining = prev.filter((tab) => tab.id !== target);
            const closedWasActive = idx >= 0 && prev[idx]!.active;
            const nextActiveId = closedWasActive
              ? remaining[Math.max(0, Math.min(idx, remaining.length - 1))]!.id
              : (remaining.find((tab) => tab.active)?.id ?? remaining[0]!.id);
            const nextTabs = remaining.map((tab) => ({ ...tab, active: tab.id === nextActiveId }));
            browserTabs.set(nextTabs);
            const nextActive = nextTabs.find((tab) => tab.active);
            if (nextActive) {
              browserUrl.set(nextActive.url);
              urlDraft.set(isBlankBrowserUrl(nextActive.url) ? "" : nextActive.url);
            }
          }
        }
        return { ok: true };
      },
      {
        key: action,
        formatError: (err) => {
          setNavBusy(false);
          return t("computerLive.navFailed", { error: errorText(err) });
        },
      },
    );
  };

  const flight = signal<Flight | null>(null);
  const clock = signal(Date.now());
  const flown = (path: Flight, now: number) => {
    const t = reduceMotion() ? 1 : path.lasts === 0 ? 1 : clamp((now - path.at) / path.lasts);
    const eased = 1 - (1 - t) ** 3;
    const arc = Math.sin(Math.PI * eased) * Math.min(0.09, Math.hypot(path.to.x - path.from.x, path.to.y - path.from.y) * 0.16);
    return { x: mix(path.from.x, path.to.x, eased), y: mix(path.from.y, path.to.y, eased) - arc, landed: t >= 1 };
  };
  const { moved, wake } = takeoverClock(controlling, (now) => {
    clock.set(now);
    const path = untracked(flight);
    return path !== null && now - path.at < path.lasts + actLasts(path.act);
  });
  const follow = (act: PointerAct, to: { x: number; y: number } | null) => {
    const now = Date.now();
    const path = untracked(flight);
    if (!path && !to) return;
    const from = path ? flown(path, now) : to!;
    const target = to ?? path!.to;
    const { w, h } = untracked(stage).screen;
    const points = Math.hypot((target.x - from.x) * w, (target.y - from.y) * h);
    const lasts = points < 1 ? 0 : flightLasts(points);
    flight.set({ from: { x: from.x, y: from.y }, to: target, at: now, lasts, act });
    wake();
  };
  const paintHand = (cx: CanvasRenderingContext2D, room: { width: number; height: number }) => {
    const path = flight();
    if (!path) return;
    const now = clock();
    const { screen, seat } = stageForRoom(room);
    const spot = flown(path, now);
    const home = pointerHome(moved());
    const since = now - path.at - (LANDS_FIRST.has(path.act) ? path.lasts : 0);
    const doing = since >= 0 && since < actLasts(path.act) && home === 0;
    paintPointer(
      cx,
      {
        x: mix(screen.x + screen.w * spot.x, seat.x + seat.w / 2, home),
        y: mix(screen.y + screen.h * spot.y, seat.y + seat.h / 2, home),
        scale: (1 - 0.75 * home) * clamp(screen.w / FULL_POINTER_FROM, SMALLEST_POINTER),
        opacity: 1 - clamp((home - 0.6) / 0.4),
      },
      doing ? path.act : "idle",
      Math.max(0, since),
    );
  };

  const ask = async (control: boolean) => {
    if (controlAction.pending() || Boolean(session()?.leaseId) === control) return;
    lastControlTarget.set(control);
    asked.set(control);
    prepareSwap();
    try {
      await controlAction.run(() => connectComputer(props.computerId, control, { source: "user" }), {
        key: "control",
        formatError: (err) => t("computerLive.controlSwitchFailed", { error: errorText(err) }),
      });
    } finally {
      asked.set(null);
    }
  };

  effect(() => {
    if (!isBrowser() || props.active === false) return;
    const unbind = keymap.bind(
      {
        [SHORTCUTS.newBrowserTab.binding]: () => {
          if (!navAction.pending()) runNav("tab_new");
        },
      },
      { when: "always" },
    );
    cleanup(unbind);
  });

  effect(() => {
    if (!controlling() || props.active === false) return;
    const unbind = keymap.bind(
      {
        escape: () => {
          void ask(false);
        },
      },
      { when: "always", overFocused: true },
    );
    cleanup(unbind);
  });

  return (
    <View class="flex-1">
    <If when={isBrowser()}>
      <View
        testID="browser-toolbar"
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.width);
          if (next > 0 && Math.abs(next - untracked(toolbarWidth)) >= 1) toolbarWidth.set(next);
        }}
        class={`h-12 shrink-0 flex-row items-center border-b-[0.5px] border-hairline bg-panel ${compactBar() ? "gap-1.5 px-2" : "gap-2 px-2.5"}`}
      >
        <View testID="browser-nav-pill" class="shrink-0">
          <GlassPillGroup>
            <GlassIconButton
              testID="browser-nav-back"
              icon="back"
              accessibilityLabel={t("computerLive.back")}
              tooltip={t("computerLive.back")}
              tooltipPlacement="bottom"
              disabled={navAction.pending()}
              onPress={() => runNav("back")}
            />
            <View class="h-3.5 w-[0.5px] bg-foreground/[0.12]" />
            <GlassIconButton
              testID="browser-nav-forward"
              icon="forward"
              accessibilityLabel={t("computerLive.forward")}
              tooltip={t("computerLive.forward")}
              tooltipPlacement="bottom"
              disabled={navAction.pending()}
              onPress={() => runNav("forward")}
            />
          </GlassPillGroup>
        </View>
        <View
          style={SURFACE_PRESETS.track}
          class={`h-9 min-w-0 flex-1 flex-row items-center gap-0.5 px-1 ${surfaceShellClass("track")}`}
        >
          <Each of={browserTabs()} key={(tab) => tab.id}>
            {(tab) => {
              const canClose = () => browserTabs().length > 1;
              return (
              <If
                when={tab().active}
                else={
                  <View
                    testID={`browser-tab-wrap-${tab().id}`}
                    style={{ borderCurve: "continuous", minWidth: compactBar() ? 42 : 68, maxWidth: 152 }}
                    class={`group h-7 flex-1 flex-row items-center gap-0.5 rounded-full active:bg-foreground/[0.14] ${compactBar() ? "pl-1 pr-1.5" : "pl-1.5 pr-2.5"} ${FILL.idle}`}
                  >
                    <View class={`relative shrink-0 items-center justify-center ${compactBar() ? "h-4 w-4" : "h-5 w-5"}`}>
                      <View
                        testID={`browser-tab-icon-${tab().id}`}
                        class={canClose() ? "opacity-100 group-hover:opacity-0" : "opacity-100"}
                        style={{ pointerEvents: "none" }}
                      >
                        <Icon name="globe" size={12} tone="muted" />
                      </View>
                      <If when={canClose()}>
                        <View
                          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                          class="items-center justify-center opacity-0 group-hover:opacity-100"
                        >
                          <NativeTooltip text={t("computerLive.closeTab")} placement="bottom">
                            <Button
                              testID={`browser-tab-close-${tab().id}`}
                              accessibilityLabel={t("computerLive.closeTab")}
                              disabled={navAction.pending()}
                              onPress={() => runNav("tab_close", undefined, tab().id)}
                              class={`shrink-0 items-center justify-center rounded-full hover:bg-foreground/[0.12] active:bg-foreground/[0.16] ${compactBar() ? "h-4 w-4" : "h-5 w-5"} ${FILL.idle}`}
                            >
                              <Icon name="close" size={12} tone="muted" />
                            </Button>
                          </NativeTooltip>
                        </View>
                      </If>
                    </View>
                    <NativeTooltip text={tab().title} placement="bottom" class="min-w-0 flex-1">
                      <Button
                        testID={`browser-tab-${tab().id}`}
                        accessibilityLabel={tab().title}
                        disabled={navAction.pending()}
                        onPress={() => runNav("tab_select", undefined, tab().id)}
                        class="h-7 min-w-0 flex-1 flex-row items-center gap-1"
                      >
                        <Text
                          class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                          style={{ numberOfLines: 1 }}
                        >
                          {tab().title}
                        </Text>
                      </Button>
                    </NativeTooltip>
                  </View>
                }
              >
                <View
                  testID={`browser-tab-${tab().id}`}
                  style={{ ...SURFACE_PRESETS.thumb, borderCurve: "continuous", minWidth: compactBar() ? 112 : 140 }}
                  class={`group h-7 flex-row items-center gap-1 rounded-full pr-1 ${surfaceShellClass("thumb")} ${lifecycle() === "active" ? "bg-toolbar-tab" : "bg-toolbar-tab/85"} ${compactBar() ? "flex-[2.4] pl-1.5" : "flex-[2.2] pl-2"}`}
                >
                  <View class={`relative shrink-0 items-center justify-center ${compactBar() ? "h-4 w-4" : "h-5 w-5"}`}>
                    <View
                      testID={`browser-tab-icon-${tab().id}`}
                      class={canClose() ? "opacity-100 group-hover:opacity-0" : "opacity-100"}
                      style={{ pointerEvents: "none" }}
                    >
                      <Icon name="globe" size={compactBar() ? 12 : 16} tone="muted" />
                    </View>
                    <If when={canClose()}>
                      <View
                        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                        class="items-center justify-center opacity-0 group-hover:opacity-100"
                      >
                        <NativeTooltip text={t("computerLive.closeTab")} placement="bottom">
                          <Button
                            testID={`browser-tab-close-${tab().id}`}
                            accessibilityLabel={t("computerLive.closeTab")}
                            disabled={navAction.pending()}
                            onPress={() => runNav("tab_close", undefined, tab().id)}
                            class={`shrink-0 items-center justify-center rounded-full hover:bg-foreground/[0.12] active:bg-foreground/[0.16] ${compactBar() ? "h-4 w-4" : "h-5 w-5"} ${FILL.idle}`}
                          >
                            <Icon name="close" size={12} tone="muted" />
                          </Button>
                        </NativeTooltip>
                      </View>
                    </If>
                  </View>
                  <Input
                    testID="browser-url-input"
                    value={urlDraft()}
                    onChange={(e) => urlDraft.set(e.value)}
                    onFocus={() => urlFocused.set(true)}
                    onBlur={() => urlFocused.set(false)}
                    onSubmit={() => runNav("open", urlDraft())}
                    placeholder={compactBar() ? t("computerLive.urlPlaceholderShort") : t("computerLive.urlPlaceholder")}
                    class="h-6 min-w-0 flex-1 bg-transparent px-1 text-[13px] text-foreground placeholder:text-muted-foreground"
                  />
                  <NativeTooltip text={t("computerLive.reload")} placement="bottom">
                    <Button
                      testID="browser-nav-reload"
                      accessibilityLabel={t("computerLive.reload")}
                      disabled={navAction.pending()}
                      onPress={() => runNav("reload")}
                      class={`h-5 w-5 shrink-0 items-center justify-center rounded-full active:bg-foreground/[0.14] ${FILL.idle}`}
                    >
                      <If
                        when={navAction.pendingKey() === "reload" || navigating()}
                        else={<Icon name="refresh" size={16} tone="muted" />}
                      >
                        <Spinner size={12} />
                      </If>
                    </Button>
                  </NativeTooltip>
                </View>
              </If>
              );
            }}
          </Each>
        </View>
        <NativeTooltip
          text={t("shortcuts.panels.newBrowserTab")}
          keys={SHORTCUTS.newBrowserTab.keys}
          placement="bottom"
          align="end"
        >
          <GlassCircleButton
            testID="browser-tab-new"
            icon="plus"
            size={36}
            accessibilityLabel={t("shortcuts.panels.newBrowserTab")}
            disabled={navAction.pending()}
            onPress={() => runNav("tab_new")}
          />
        </NativeTooltip>
      </View>
      <View class="shrink-0 px-2.5">
        <InlineErrorSlot
          testID="browser-nav-error"
          compact
          class={navAction.error() !== null ? "pt-2" : ""}
          message={navAction.error()}
          onDismiss={navAction.clearError}
        />
      </View>
    </If>
    <If when={!session() && failure() === null}>
      <View class="flex-1 items-center justify-center gap-2.5 px-6">
        <Spinner size={16} />
        <Text class="text-[12px] text-muted-foreground">{t("computerLive.connecting")}</Text>
      </View>
    </If>
    <If when={!session() ? failure() : null}>
      {(message) => <EmptyState title={t("computerLive.openFailed")} detail={message()} action={{ label: t("computerLive.retry"), onPress: () => void connect() }} />}
    </If>
    <If when={session()}>
      <View
        testID="computer-live-container"
        onLayout={(e) => { const prev = untracked(pane); const next = e.bounds.size; if (prev.width !== next.width || prev.height !== next.height) pane.set({ width: next.width, height: next.height }); }}
        class="flex-1"
      >
        <If when={controlling()}>
          <Button
            testID="computer-live-backdrop"
            accessibilityLabel={t("computerLive.handBackLabel")}
            onPress={() => void ask(false)}
            class="absolute inset-0"
          >
            <View class="flex-1" />
          </Button>
        </If>
        <Canvas
          testID={stage().narrow ? "computer-live-frame-narrow" : "computer-live-frame-wide"}
          class="absolute inset-0"
          style={{ pointerEvents: "none" }}
          draw={(cx, room) => paintTakeover(cx, stageForRoom(room), moved(), palette(), { singleCapsule: true })}
        />
        <View
          style={{
            position: "absolute",
            left: stage().screen.x,
            top: stage().screen.y,
            width: stage().screen.w,
            height: stage().screen.h,
            borderRadius: 12,
            borderCurve: "continuous",
            overflow: "hidden",
            backgroundColor: DOT_VIEWPORT_GROUND,
            boxShadow: DOT_VIEWPORT_SHADOW,
          }}
        >
          <WebView
            testID="computer-live-webview"
            ref={(ref) => {
              page = ref ?? undefined;
            }}
            html={firstPage()}
            baseUrl={hostConfig()?.url}
            onMessage={(e) => onViewerMessage(e.data)}
            class="flex-1"
          />
          <If when={shouldShowBlankOverlay()}>
            <View
              testID="browser-blank-overlay"
              class="absolute inset-0 items-center justify-center gap-2 bg-card px-6"
              style={{ pointerEvents: "none" }}
            >
              <If
                when={navigating() && Boolean(pendingHost())}
                else={
                  <>
                    <View class="h-9 w-9 items-center justify-center rounded-full bg-foreground/[0.06]">
                      <Icon name="globe" size={18} tone="muted" />
                    </View>
                    <Text class="text-center text-[13px] font-medium text-foreground">
                      {t("computerLive.blankTitle")}
                    </Text>
                    <Text class="text-center text-[12px] text-muted-foreground">
                      {t("computerLive.blankDetail")}
                    </Text>
                  </>
                }
              >
                <Spinner size={16} />
                <Text class="text-center text-[13px] font-medium text-foreground">
                  {t("computerLive.openingHost", { host: pendingHost() })}
                </Text>
              </If>
            </View>
          </If>
          <If when={!controlling()}>
            <Button
              testID="computer-live-takeover-overlay"
              accessibilityLabel={t("computerLive.takeOverLabel")}
              onPress={() => void ask(true)}
              class="absolute inset-0"
            >
              <View class="flex-1" />
            </Button>
          </If>
        </View>
        <View
          testID="computer-live-switch"
          style={{
            position: "absolute",
            left: 0,
            right: 0,
            top: stage().seat.y,
            alignItems: "center",
            pointerEvents: "box-none",
          }}
        >
          <If
            when={isBrowser() && props.onSelectMachine ? activeMachine() : null}
            else={
              <Button
                testID="computer-live-machine-capsule"
                accessibilityLabel={computer()?.machine?.name ?? t("computerLive.machineFallback")}
                onLayout={(e) => {
                  const next = Math.max(104, Math.min(220, Math.round(e.bounds.size.width)));
                  if (Math.abs(next - untracked(capsuleWidth)) >= 1) capsuleWidth.set(next);
                }}
                onPress={() => void ask(!controlling())}
                style={glassCapsuleStyle}
                class={`group h-9 shrink-0 flex-row items-center gap-2 px-3.5 active:bg-foreground/[0.14] ${FILL.idle} ${surfaceShellClass("capsule")}`}
              >
                <GlassFill corner={999} pressable />
                <Icon name="monitor" size={16} tone="fg" />
                <Text class="max-w-[144px] text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                  {computer()?.machine?.name ?? t("computerLive.machineFallback")}
                </Text>
              </Button>
            }
          >
            {(machine) => (
              <NativeTooltip
                text={t("computerLive.switchMachine")}
                placement="bottom"
                onLayout={(bounds) => {
                  const next = Math.max(104, Math.min(220, Math.round(bounds.size.width)));
                  if (Math.abs(next - untracked(capsuleWidth)) >= 1) capsuleWidth.set(next);
                }}
              >
                <MenuButton
                  testID="browser-machine-picker"
                  accessibilityLabel={`${t("computerLive.switchMachine")} · ${deviceName(machine())}`}
                  disabled={machineList().length <= 1 && !controlling()}
                  items={() => {
                    const rows = machineList().map((m) => {
                      const hint = isSelfMachine(m, selfMachineId())
                        ? t("computerLive.localBadge")
                        : machinePageHint(m.id);
                      return {
                        label: hint ? `${deviceName(m)} · ${hint}` : deviceName(m),
                        checked: m.id === machine().id,
                        onSelect: () => props.onSelectMachine?.(m.id),
                      };
                    });
                    if (controlling()) {
                      return [
                        ...rows,
                        { type: "separator" as const },
                        { label: t("computerLive.handBackMenu"), onSelect: () => void ask(false) },
                      ];
                    }
                    return rows;
                  }}
                  style={glassCapsuleStyle}
                  class={`group h-9 shrink-0 flex-row items-center gap-2 px-3.5 active:bg-foreground/[0.14] ${FILL.idle} ${surfaceShellClass("capsule")}`}
                >
                  <GlassFill corner={999} pressable />
                  <MachineMark machine={machine()} size={16} />
                  <Text class="max-w-[144px] text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                    {deviceName(machine())}
                  </Text>
                  <If when={machineList().length > 1 || controlling()}>
                    <Icon name="chevron-down" size={12} tone="muted" />
                  </If>
                </MenuButton>
              </NativeTooltip>
            )}
          </If>
        </View>
        <View
          class="absolute left-3 right-3 top-3"
          style={{ pointerEvents: controlAction.error() !== null ? "auto" : "none" }}
        >
          <InlineErrorSlot
            testID="computer-live-control-error"
            compact
            message={controlAction.error()}
            onRetry={() => {
              const target = lastControlTarget();
              if (target !== null) void ask(target);
            }}
            onDismiss={controlAction.clearError}
          />
        </View>
        <Canvas testID="computer-live-pointer" class="absolute inset-0" style={{ pointerEvents: "none" }} draw={paintHand} />
      </View>
    </If>
    </View>
  );
}
