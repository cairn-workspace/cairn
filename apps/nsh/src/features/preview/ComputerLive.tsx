import {
  type CanvasRenderingContext2D,
  Canvas,
  cleanup,
  colorScheme,
  computed,
  effect,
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
import { t } from "../../i18n";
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
import { takeoverClock } from "../../lib/takeover-clock";
import {
  COMPUTER_SAY_GAP,
  computeComputerStage,
  paintTakeover,
  pointerHome,
  SEAT,
  type Stage,
} from "../../lib/takeover-motion";
import { bootstrapData, errorText, hostConfig } from "../../store/app-store/state";
import { computers, computerScreenSessions, connectComputer, disconnectComputer } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { EmptyState } from "../../ui/search-field";
import { Spinner } from "../../ui/loading";
import { DOT_VIEWPORT_GROUND, DOT_VIEWPORT_SHADOW, FILL, TAKEOVER_COLORS } from "../../ui/surface-tokens";
import { TakeoverHint, TakeoverSwitch } from "../../ui/takeover-seat";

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

export function ComputerLive(props: { computerId: string; initialControl?: boolean; active?: boolean }) {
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
  const browserTabs = signal<BrowserTabItem[]>([
    {
      id: "t1",
      url: initialUrl,
      title: browserTabTitle({ url: initialUrl }, t("computerLive.untitledTab")),
      active: true,
    },
  ]);
  let tabCounter = 1;

  const prepareSwap = () => {
    page?.injectJavaScript("window.cairnPrepareSwap && window.cairnPrepareSwap()");
  };

  const connect = () => {
    failure.set(null);
    return connectComputer(props.computerId, Boolean(props.initialControl), { source: "mount" }).catch((err) => void failure.set(errorText(err)));
  };
  untracked(() => void connect());
  const mounted = untracked(() => props.computerId);
  cleanup(() => disconnectComputer(mounted));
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
  const stage = computed<Stage>(() => computeComputerStage(pane().width, pane().height, ratio()));
  const stageForRoom = (room: { width: number; height: number }): Stage =>
    room.width > 0 && room.height > 0 ? computeComputerStage(room.width, room.height, ratio()) : stage();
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
    if (message.type === "size" && message.width && message.height) ratio.set(message.width / message.height);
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
        formatError: (err) => t("computerLive.navFailed", { error: errorText(err) }),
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
        x: mix(screen.x + screen.w * spot.x, seat.x + 44, home),
        y: mix(screen.y + screen.h * spot.y, seat.y + 20, home),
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

  return (
    <View class="flex-1">
    <If when={isBrowser()}>
      <View
        testID="browser-tab-bar"
        class="h-9 shrink-0 flex-row items-center gap-1 border-b-[0.5px] border-border bg-panel px-2"
      >
        <View class="min-w-0 flex-1 flex-row items-center gap-1">
          <Each of={browserTabs()} key={(tab) => tab.id}>
            {(tab) => (
              <View
                testID={`browser-tab-wrap-${tab().id}`}
                style={{ borderCurve: "continuous", maxWidth: 200 }}
                class={`h-7 min-w-[84px] flex-1 flex-row items-center gap-1 rounded-[8px] border-[0.5px] pl-2 pr-1 ${
                  tab().active
                    ? "border-border bg-background"
                    : "border-transparent bg-foreground/[0.04]"
                }`}
              >
                <Button
                  testID={`browser-tab-${tab().id}`}
                  accessibilityLabel={tab().title}
                  disabled={navAction.pending()}
                  onPress={() => {
                    if (!tab().active) runNav("tab_select", undefined, tab().id);
                  }}
                  class="min-w-0 flex-1 flex-row items-center gap-1.5"
                >
                  <Icon name="globe" size={12} tone={tab().active ? "fg" : "muted"} />
                  <Text
                    class={`min-w-0 flex-1 text-[12px] ${
                      tab().active ? "font-medium text-foreground" : "text-muted-foreground"
                    }`}
                    style={{ numberOfLines: 1 }}
                  >
                    {tab().title}
                  </Text>
                </Button>
                <If when={browserTabs().length > 1}>
                  <Button
                    testID={`browser-tab-close-${tab().id}`}
                    accessibilityLabel={t("computerLive.closeTab")}
                    disabled={navAction.pending()}
                    onPress={() => runNav("tab_close", undefined, tab().id)}
                    class={`h-5 w-5 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
                  >
                    <Icon name="close" size={12} tone="muted" />
                  </Button>
                </If>
              </View>
            )}
          </Each>
        </View>
        <Button
          testID="browser-tab-new"
          accessibilityLabel={t("computerLive.newTab")}
          disabled={navAction.pending()}
          onPress={() => runNav("tab_new")}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full border-[0.5px] border-border bg-foreground/[0.04] ${FILL.idle}`}
        >
          <Icon name="plus" size={16} tone="fg" />
        </Button>
      </View>
      <View testID="browser-toolbar" class="h-11 shrink-0 flex-row items-center gap-2 border-b-[0.5px] border-border bg-panel px-3">
        <View
          testID="browser-nav-pill"
          class="h-8 shrink-0 flex-row items-center rounded-full border-[0.5px] border-border bg-foreground/[0.04] px-0.5"
        >
          <Button
            testID="browser-nav-back"
            accessibilityLabel={t("computerLive.back")}
            disabled={navAction.pending()}
            onPress={() => runNav("back")}
            class={`h-8 w-9 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
          >
            <Icon name="back" size={20} tone="fg" />
          </Button>
          <View class="h-4 w-[0.5px] bg-foreground/[0.12]" />
          <Button
            testID="browser-nav-forward"
            accessibilityLabel={t("computerLive.forward")}
            disabled={navAction.pending()}
            onPress={() => runNav("forward")}
            class={`h-8 w-9 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
          >
            <Icon name="forward" size={20} tone="fg" />
          </Button>
        </View>
        <Button
          testID="browser-nav-reload"
          accessibilityLabel={t("computerLive.reload")}
          disabled={navAction.pending()}
          onPress={() => runNav("reload")}
          class={`h-8 w-8 shrink-0 items-center justify-center rounded-full border-[0.5px] border-border bg-foreground/[0.04] ${FILL.idle}`}
        >
          <If when={navAction.pendingKey() === "reload"} else={<Icon name="refresh" size={18} tone="fg" />}>
            <Spinner size={14} />
          </If>
        </Button>
        <Input
          testID="browser-url-input"
          value={urlDraft()}
          onChange={(e) => urlDraft.set(e.value)}
          onFocus={() => urlFocused.set(true)}
          onBlur={() => urlFocused.set(false)}
          onSubmit={() => runNav("open", urlDraft())}
          placeholder={t("computerLive.urlPlaceholder")}
          class="h-8 min-w-0 flex-1 rounded-full border-[0.5px] border-border bg-foreground/[0.05] px-3.5 text-[13px] text-foreground placeholder:text-muted-foreground"
        />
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
          draw={(cx, room) => paintTakeover(cx, stageForRoom(room), moved(), palette())}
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
          <If when={isBrowser() && isBlankBrowserUrl(browserUrl()) && !controlling()}>
            <View
              testID="browser-blank-overlay"
              class="absolute inset-0 items-center justify-center gap-2 bg-card px-6"
              style={{ pointerEvents: "none" }}
            >
              <View class="h-9 w-9 items-center justify-center rounded-full bg-foreground/[0.06]">
                <Icon name="globe" size={18} tone="muted" />
              </View>
              <Text class="text-center text-[13px] font-medium text-foreground">
                {t("computerLive.blankTitle")}
              </Text>
              <Text class="text-center text-[12px] text-muted-foreground">
                {t("computerLive.blankDetail")}
              </Text>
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
        <TakeoverSwitch
          testIDPrefix="computer-live"
          seat={stage().seat}
          moved={moved()}
          controlling={controlling()}
          palette={palette()}
          onSelect={(next) => void ask(next)}
        />
        <TakeoverHint
          testID="computer-live-say"
          top={stage().seat.y + SEAT.height + COMPUTER_SAY_GAP}
          controlling={controlling()}
        />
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
