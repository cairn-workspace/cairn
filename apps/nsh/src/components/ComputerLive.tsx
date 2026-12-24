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
import { Button } from "nsh/base";
import { actLasts, flightLasts, paintPointer, POINTER_ACTS, type PointerAct } from "../lib/cairn-pointer";
import { buildComputerViewerHtml } from "../lib/computer-viewer-html";
import { clamp, mix } from "../lib/curves";
import { paintTakeover, pointerHome, SEAT, type Stage, TAKEOVER_MS } from "../lib/takeover-motion";
import { errorText, hostConfig } from "../store/app-store/state";
import { computers, computerScreenSessions, connectComputer, disconnectComputer, showToast } from "../store/app-store";
import { EmptyState } from "../ui/search-field";
import { Spinner } from "../ui/loading";
import { DOT_VIEWPORT_GROUND, DOT_VIEWPORT_SHADOW, TAKEOVER_COLORS } from "../ui/surface-tokens";
import { TakeoverHint, TakeoverSwitch } from "../ui/takeover-seat";

const WIDE_FROM = 500;
const SCREEN_RATIO = 1.6;
const SEAT_GAP = 8;
const SAY_GAP = 12;
const FOOT = SEAT_GAP + SEAT.height + SAY_GAP + 18;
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

export function ComputerLive(props: { computerId: string; initialControl?: boolean }) {
  const session = () => computerScreenSessions()[props.computerId];
  const asked = signal<boolean | null>(null);
  const controlling = computed(() => asked() ?? Boolean(session()?.leaseId));
  const failure = signal<string | null>(null);
  const ratio = signal(SCREEN_RATIO);
  const connect = () => {
    failure.set(null);
    return connectComputer(props.computerId, Boolean(props.initialControl)).catch((err) => void failure.set(errorText(err)));
  };
  untracked(() => void connect());
  const mounted = untracked(() => props.computerId);
  cleanup(() => disconnectComputer(mounted));
  const pane = signal({ width: 420, height: 680 });
  const isWide = () => pane().width >= WIDE_FROM;
  const stage = computed<Stage>(() => {
    const { width, height } = pane();
    const side = isWide() ? 32 : 18;
    const w = Math.min(Math.max(SEAT.width, width - side * 2), Math.round(Math.max(150, height - FOOT - 40) * ratio()), 920);
    const h = Math.round(w / ratio());
    const x = Math.round((width - w) / 2);
    const y = Math.max(12, Math.round((height - h - FOOT) / 2));
    return {
      screen: { x, y, w, h },
      seat: { x: Math.round((width - SEAT.width) / 2), y: y + h + SEAT_GAP, w: SEAT.width, h: SEAT.height },
      narrow: !isWide(),
    };
  });
  const palette = () => TAKEOVER_COLORS[colorScheme() === "dark" ? "dark" : "light"];

  const computer = () => computers().find((c) => c.id === props.computerId);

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
    try {
      await connectComputer(props.computerId, Boolean(session()?.leaseId));
    } catch (err) {
      page?.injectJavaScript(`window.cairnFailed(${JSON.stringify(errorText(err)).replace(/</g, "\\u003c")})`);
    }
  };
  const onViewerMessage = (data: unknown) => {
    const message = JSON.parse(String(data)) as { type: string; width?: number; height?: number; act?: string; x?: number; y?: number };
    if (message.type === "reconnect") void reconnect();
    if (message.type === "size" && message.width && message.height) ratio.set(message.width / message.height);
    const act = POINTER_ACTS.find((known) => known === message.act);
    if (message.type === "act" && act) follow(act, message.x === undefined || message.y === undefined ? null : { x: clamp(message.x), y: clamp(message.y) });
  };

  const moved = signal(untracked(controlling) ? TAKEOVER_MS : 0);
  const flight = signal<Flight | null>(null);
  const clock = signal(Date.now());
  let frame: number | undefined;
  let last = 0;
  const flown = (path: Flight, now: number) => {
    const t = reduceMotion() ? 1 : path.lasts === 0 ? 1 : clamp((now - path.at) / path.lasts);
    const eased = 1 - (1 - t) ** 3;
    const arc = Math.sin(Math.PI * eased) * Math.min(0.09, Math.hypot(path.to.x - path.from.x, path.to.y - path.from.y) * 0.16);
    return { x: mix(path.from.x, path.to.x, eased), y: mix(path.from.y, path.to.y, eased) - arc, landed: t >= 1 };
  };
  const step = () => {
    frame = undefined;
    const now = Date.now();
    const target = controlling() ? TAKEOVER_MS : 0;
    const by = Math.min(50, now - last);
    last = now;
    const at = untracked(moved);
    if (at !== target) moved.set(reduceMotion() ? target : clamp(at + (target > at ? by : -by), 0, TAKEOVER_MS));
    clock.set(now);
    const path = untracked(flight);
    if (untracked(moved) !== target || (path && now - path.at < path.lasts + actLasts(path.act))) run();
  };
  const run = () => {
    if (frame === undefined) frame = requestAnimationFrame(step);
  };
  const wake = () => {
    if (frame !== undefined) return;
    last = Date.now();
    run();
  };
  cleanup(() => {
    if (frame !== undefined) cancelAnimationFrame(frame);
  });
  effect(() => {
    void controlling();
    untracked(wake);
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
  const paintHand = (cx: CanvasRenderingContext2D) => {
    const path = flight();
    if (!path) return;
    const now = clock();
    const { screen, seat } = stage();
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
    if (asked() !== null || Boolean(session()?.leaseId) === control) return;
    asked.set(control);
    await connectComputer(props.computerId, control).catch((err) => showToast(`控制切换失败：${errorText(err)}`));
    asked.set(null);
  };

  return (
    <View class="flex-1">
    <If when={!session() && failure() === null}>
      <View class="flex-1 items-center justify-center gap-2.5 px-6">
        <Spinner size={16} />
        <Text class="text-[12.5px] text-muted-foreground">正在连接画面…</Text>
      </View>
    </If>
    <If when={!session() ? failure() : null}>
      {(message) => <EmptyState title="打不开画面" detail={message()} action={{ label: "重试", onPress: () => void connect() }} />}
    </If>
    <If when={session()}>
      <View
        testID="computer-live-container"
        onLayout={(e) => pane.set(e.bounds.size)}
        class="flex-1"
      >
        <If when={controlling()}>
          <Button
            testID="computer-live-backdrop"
            accessibilityLabel="点画面外交还控制权"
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
          draw={(cx) => paintTakeover(cx, stage(), moved(), palette())}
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
          <If when={!controlling()}>
            <Button
              testID="computer-live-takeover-overlay"
              accessibilityLabel="点画面接管"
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
          top={stage().seat.y + SEAT.height + SAY_GAP}
          controlling={controlling()}
        />
        <Canvas testID="computer-live-pointer" class="absolute inset-0" style={{ pointerEvents: "none" }} draw={paintHand} />
      </View>
    </If>
    </View>
  );
}
