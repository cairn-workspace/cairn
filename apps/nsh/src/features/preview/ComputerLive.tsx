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
import { isBlankBrowserUrl, normalizeBrowserUrl } from "../../lib/computer-control";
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
  const navAction = useFallibleAction<"back" | "forward" | "reload" | "open">({ resetOn: () => props.computerId });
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
    const message = JSON.parse(String(data)) as { type: string; width?: number; height?: number; act?: string; x?: number; y?: number; url?: string };
    if (message.type === "reconnect") void reconnect();
    if (message.type === "size" && message.width && message.height) ratio.set(message.width / message.height);
    if (message.type === "url" && typeof message.url === "string") {
      browserUrl.set(message.url);
      if (!untracked(urlFocused)) urlDraft.set(isBlankBrowserUrl(message.url) ? "" : message.url);
    }
    const act = POINTER_ACTS.find((known) => known === message.act);
    if (message.type === "act" && act) follow(act, message.x === undefined || message.y === undefined ? null : { x: clamp(message.x), y: clamp(message.y) });
  };

  const runNav = (action: "back" | "forward" | "reload" | "open", rawUrl?: string) => {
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
        await sendBrowserAction(host, teamId, props.computerId, url ? { action, url } : { action });
        if (url) {
          browserUrl.set(url);
          urlDraft.set(url);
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
      <View testID="browser-toolbar" class="h-10 shrink-0 flex-row items-center gap-1.5 border-b-[0.5px] border-border bg-panel px-2.5">
        <Button
          testID="browser-nav-back"
          accessibilityLabel={t("computerLive.back")}
          disabled={navAction.pending()}
          onPress={() => runNav("back")}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
        >
          <Icon name="chevron-left" size={16} tone="fg" />
        </Button>
        <Button
          testID="browser-nav-forward"
          accessibilityLabel={t("computerLive.forward")}
          disabled={navAction.pending()}
          onPress={() => runNav("forward")}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
        >
          <Icon name="chevron-right" size={16} tone="fg" />
        </Button>
        <Button
          testID="browser-nav-reload"
          accessibilityLabel={t("computerLive.reload")}
          disabled={navAction.pending()}
          onPress={() => runNav("reload")}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${FILL.idle}`}
        >
          <If when={navAction.pendingKey() === "reload"} else={<Icon name="refresh" size={16} tone="fg" />}>
            <Spinner size={12} />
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
          class="h-7 min-w-0 flex-1 rounded-full bg-foreground/[0.06] px-3 text-[12px] text-foreground placeholder:text-muted-foreground"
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
