import {
  type CanvasRenderingContext2D,
  Canvas,
  cleanup,
  colorScheme,
  computed,
  effect,
  Path2D,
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
import { paintTakeover, pointerHome, SEAT, seatInk, type Stage, TAKEOVER_MS } from "../lib/takeover-motion";
import { errorText, hostConfig } from "../store/app-store/state";
import { computers, computerScreenSessions, connectComputer, disconnectComputer, showToast } from "../store/app-store";
import { EmptyState } from "../ui/search-field";
import { Spinner } from "../ui/loading";
import { DOT_VIEWPORT_SHADOW, TAKEOVER_COLORS } from "../ui/surface-tokens";

const WIDE_FROM = 500;
const SCREEN_RATIO = 1.6;
const SEAT_GAP = 8;
const SAY_GAP = 12;
const FOOT = SEAT_GAP + SEAT.height + SAY_GAP + 18;
const SMALLEST_MARK = 0.75;
const DESKTOP_POINTS = 1_600;

const LANDS_FIRST: ReadonlySet<PointerAct> = new Set(["click", "drag"]);

const SEAT_ICONS = {
  cairn: {
    path: new Path2D("M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60M16 77C26 62 52 25 74 23C96 21 82 50 57 61"),
    size: 100,
    line: 10.5,
  },
  owner: {
    path: new Path2D("M10.5 4.25a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM8 9.25c-2.245 0-4.318 1.055-5.134 3.046-.419 1.022.529 1.954 1.633 1.954h7.002c1.104 0 2.052-.932 1.633-1.954C12.318 10.305 10.245 9.25 8 9.25Z"),
    size: 16,
    line: 1.5,
  },
} as const;

function Seat(props: { who: keyof typeof SEAT_ICONS; label: string; chosen: boolean; color: string; onPress: () => void }) {
  const draw = (cx: CanvasRenderingContext2D, room: { width: number }) => {
    const { path, size, line } = SEAT_ICONS[props.who];
    cx.scale(room.width / size, room.width / size);
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.lineWidth = line;
    cx.strokeStyle = props.color;
    cx.stroke(path);
  };
  return (
    <Button
      testID={`computer-live-seat-${props.who}`}
      role="radio"
      accessibilityLabel={props.who === "owner" ? "你来操作" : "Cairn 来操作"}
      accessibilityState={{ checked: props.chosen }}
      onPress={props.onPress}
      class="h-full flex-1 flex-row items-center justify-center gap-1.5 rounded-full"
    >
      <Canvas style={{ width: 15, height: 15 }} draw={draw} />
      <Text class="text-[13px] font-medium" style={{ color: props.color }}>{props.label}</Text>
    </Button>
  );
}

interface Flight {
  from: { x: number; y: number };
  to: { x: number; y: number };
  at: number;
  lasts: number;
  act: PointerAct;
}

export function ComputerLive(props: { computerId: string }) {
  const session = () => computerScreenSessions()[props.computerId];
  const asked = signal<boolean | null>(null);
  const controlling = computed(() => asked() ?? Boolean(session()?.leaseId));
  const failure = signal<string | null>(null);
  const ratio = signal(SCREEN_RATIO);
  const connect = () => {
    failure.set(null);
    return connectComputer(props.computerId, false).catch((err) => void failure.set(errorText(err)));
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
  const drawsArrow = () => computer()?.kind === "browser";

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
    const lasts = points < 1 || !untracked(drawsArrow) ? 0 : flightLasts(points);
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
    const arrow = drawsArrow();
    paintPointer(
      cx,
      {
        x: mix(screen.x + screen.w * spot.x, seat.x + 44, home),
        y: mix(screen.y + screen.h * spot.y, seat.y + 20, home),
        scale: (1 - 0.75 * home) * (arrow ? 1 : clamp(screen.w / DESKTOP_POINTS, SMALLEST_MARK)),
        opacity: 1 - clamp((home - 0.6) / 0.4),
      },
      doing ? path.act : "idle",
      Math.max(0, since),
      arrow,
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
            backgroundColor: "#484a4d",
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
        <View
          testID="computer-live-switch"
          role="radiogroup"
          accessibilityLabel="谁来操作"
          class="flex-row p-1"
          style={{ position: "absolute", left: stage().seat.x, top: stage().seat.y, width: SEAT.width, height: SEAT.height }}
        >
          <Seat who="cairn" label="Cairn" chosen={!controlling()} color={seatInk(moved(), "cairn", palette())} onPress={() => void ask(false)} />
          <Seat who="owner" label="你" chosen={controlling()} color={seatInk(moved(), "owner", palette())} onPress={() => void ask(true)} />
        </View>
        <View class="absolute left-0 right-0 items-center px-4" style={{ top: stage().seat.y + SEAT.height + SAY_GAP, pointerEvents: "none" }}>
          <Text testID="computer-live-say" class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {controlling() ? "Cairn 已暂停。点画面外或「Cairn」交还" : "要自己操作，点「你」或直接点画面"}
          </Text>
        </View>
        <Canvas testID="computer-live-pointer" class="absolute inset-0" style={{ pointerEvents: "none" }} draw={paintHand} />
      </View>
    </If>
    </View>
  );
}
