import {
  cleanup,
  computed,
  createMotion,
  effect,
  Image,
  type JSX,
  reduceMotion,
  signal,
  Text,
  untracked,
  View,
  type ViewRef,
  WebView,
  type WebViewRef,
} from "nsh";
import { Button } from "nsh/base";
import { buildComputerViewerHtml } from "../lib/computer-viewer-html";
import { errorText, hostConfig } from "../store/app-store/state";
import { computers, computerScreenSessions, connectComputer, disconnectComputer, showToast } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { EmptyState } from "../ui/search-field";
import { Spinner } from "../ui/loading";
import { DOT_CONTROL_BLUE, DOT_VIEWPORT_SHADOW } from "../ui/surface-tokens";

const RING = 2.5;
const BAR = 48;
const CHIN = 42;
const EAR = 18;
const WIDE_FROM = 500;
const SCREEN_RATIO = 1.6;
const WRAP_MS = 360;

const ear = (path: string) =>
  `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 18 18"><path d="${path}" fill="${DOT_CONTROL_BLUE}"/></svg>`)}`;
const EAR_LEFT = ear("M0 0 L18 0 L18 18 A18 18 0 0 0 0 0 Z");
const EAR_RIGHT = ear("M0 0 L18 0 A18 18 0 0 0 0 18 Z");

function Swapped(props: { shown: boolean; arriveAfter: number; children?: JSX.Element }) {
  const fade = createMotion({ initial: { opacity: untracked(() => props.shown) ? 1 : 0 } });
  effect(() => {
    const shown = props.shown;
    void fade.play({ keyframes: { opacity: [shown ? 1 : 0] }, duration: shown ? 200 : 120, delay: shown ? props.arriveAfter : 0, easing: "easeOut" });
  });
  return (
    <View
      style={{ opacity: fade.opacity, pointerEvents: props.shown ? "auto" : "none" }}
      accessibilityElementsHidden={!props.shown}
      class="absolute inset-0 items-center justify-center"
    >
      {props.children}
    </View>
  );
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
  const screenWidth = () => {
    const side = isWide() ? 32 : 18;
    const room = Math.max(150, pane().height - BAR - 60);
    return Math.min(Math.max(220, pane().width - side * 2), Math.round(room * ratio()), 920);
  };
  const screenHeight = () => Math.round(screenWidth() / ratio());
  const framed = () => ({ width: screenWidth() + RING * 2, height: screenHeight() + RING * 2 });

  let page: WebViewRef | undefined;
  let wrap: ViewRef | undefined;
  let shownUrl = "";
  const viewerSession = () => {
    const now = session();
    return now && { wsUrl: now.wsUrl, wsProtocols: now.info.wsProtocols ?? [], interactive: Boolean(now.leaseId) };
  };
  const firstPage = () =>
    untracked(() => {
      const first = viewerSession();
      if (!first) return "";
      const computer = computers().find((c) => c.id === props.computerId);
      shownUrl = first.wsUrl;
      return buildComputerViewerHtml({
        ...first,
        kind: computer?.kind === "browser" ? "browser" : "desktop",
        title: computer?.machine?.name ?? "",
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
    const message = JSON.parse(String(data)) as { type: string; width?: number; height?: number };
    if (message.type === "reconnect") void reconnect();
    if (message.type === "size" && message.width && message.height) ratio.set(message.width / message.height);
  };

  const blue = createMotion({ initial: { opacity: untracked(controlling) ? 1 : 0 } });
  let was = untracked(controlling);
  effect(() => {
    const now = controlling();
    if (now === was) return;
    was = now;
    void blue.play({ keyframes: { opacity: [now ? 1 : 0] }, duration: 100, delay: now ? 0 : WRAP_MS - 100, easing: "easeOut" });
    if (!reduceMotion()) wrap?.animateLayout({ type: "easeInEaseOut", duration: WRAP_MS });
  });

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
        class="flex-1 items-center justify-center"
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
        <View
          testID={controlling() ? (isWide() ? "computer-live-wide-chin" : "computer-live-narrow-bar") : undefined}
          style={{ width: framed().width, height: framed().height + BAR }}
        >
          <View
            ref={(ref) => {
              wrap = ref ?? undefined;
            }}
            style={{ opacity: blue.opacity, height: controlling() ? framed().height + BAR : BAR, pointerEvents: "none" }}
            class="absolute bottom-0 left-0 right-0 overflow-hidden"
          >
            <View class="absolute bottom-0 left-0 right-0 items-center" style={{ height: framed().height + BAR }}>
              <View
                style={{
                  width: framed().width,
                  height: framed().height + (isWide() ? 0 : BAR),
                  borderRadius: 14,
                  borderCurve: "continuous",
                  backgroundColor: DOT_CONTROL_BLUE,
                }}
              />
              <If when={isWide()}>
                <View class="flex-row" style={{ marginTop: -1, height: CHIN }}>
                  <Image src={EAR_LEFT} style={{ width: EAR, height: EAR }} />
                  <View
                    style={{
                      width: 216,
                      height: CHIN,
                      borderBottomLeftRadius: 18,
                      borderBottomRightRadius: 18,
                      borderCurve: "continuous",
                      backgroundColor: DOT_CONTROL_BLUE,
                    }}
                  />
                  <Image src={EAR_RIGHT} style={{ width: EAR, height: EAR }} />
                </View>
              </If>
            </View>
          </View>

          <View
            style={{
              position: "absolute",
              top: RING,
              left: RING,
              width: screenWidth(),
              height: screenHeight(),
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

          <View class="absolute bottom-0 left-0 right-0" style={{ height: isWide() ? BAR : BAR + RING }}>
            <Swapped shown={!controlling()} arriveAfter={WRAP_MS - 60}>
              <FloatingSurface
                preset="capsule"
                testID={controlling() ? undefined : "computer-live-observe-pill"}
                class="flex-row items-center gap-2.5 py-1 pl-4 pr-1"
              >
                <Text class="text-[13px] font-medium text-foreground">Cairn 正在控制</Text>
                <Button
                  testID={controlling() ? undefined : "computer-live-control"}
                  onPress={() => void ask(true)}
                  class="h-7 items-center justify-center rounded-full bg-foreground px-3.5 hover:bg-foreground/80"
                >
                  <Text class="text-[12.5px] font-medium text-background">接管</Text>
                </Button>
              </FloatingSurface>
            </Swapped>
            <Swapped shown={controlling()} arriveAfter={60}>
              <View class="flex-row items-center gap-3" style={{ marginTop: isWide() ? -6 : 0 }}>
                <Text class="text-[13px] font-medium text-white">你正在控制</Text>
                <Button
                  testID={controlling() ? "computer-live-control" : undefined}
                  onPress={() => void ask(false)}
                  class="h-7 items-center justify-center rounded-full bg-black/[0.22] px-3.5 hover:opacity-90"
                >
                  <Text class="text-[12.5px] font-medium text-white">交还控制权</Text>
                </Button>
              </View>
            </Swapped>
          </View>
        </View>
      </View>
    </If>
    </View>
  );
}
