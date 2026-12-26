import { Canvas, cleanup, colorScheme, computed, effect, Image, reduceMotion, signal, Text, token, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { clamp } from "../lib/curves";
import {
  computePhoneStage,
  paintCutoutLens,
  paintHomeActionIcon,
  paintPhoneBezel,
  paintStatusBarIcons,
} from "../lib/mobile-bezel";
import {
  type MobileControlHolder,
  type MobileDeviceTarget,
  type MobileToolbarAction,
  mobileDeviceMetaLine,
} from "../lib/mobile-device";
import { paintTakeover, TAKEOVER_MS } from "../lib/takeover-motion";
import { showToast } from "../store/app-store";
import { Icon } from "../ui/icons";
import { StatusDot } from "../ui/primitives";
import { DOT_VIEWPORT_SHADOW, FILL, MOBILE_BEZEL_COLORS, TAKEOVER_COLORS } from "../ui/surface-tokens";
import { TakeoverHint, TakeoverSwitch } from "../ui/takeover-seat";

export interface MobileLiveViewProps {
  device: MobileDeviceTarget;
  initialControl?: MobileControlHolder;
  onAction?: (action: MobileToolbarAction) => void;
  onControlChange?: (holder: MobileControlHolder) => void | Promise<boolean>;
  onTap?: (x: number, y: number) => void;
}

function actionLabel(action: MobileToolbarAction): string {
  switch (action) {
    case "back":
      return t("mobile.action.back");
    case "home":
      return t("mobile.action.home");
    case "screenshot":
      return t("mobile.action.screenshot");
  }
}

export function MobileLiveView(props: MobileLiveViewProps) {
  const controlling = signal<boolean>(props.initialControl === "human");
  const stageBox = signal({ width: 336, height: 700 });
  const stage = computed(() => computePhoneStage(stageBox().width, stageBox().height, props.device.os));
  const stageForRoom = (room: { width: number; height: number }) =>
    room.width > 0 && room.height > 0 ? computePhoneStage(room.width, room.height, props.device.os) : stage();
  const palette = () => TAKEOVER_COLORS[colorScheme() === "dark" ? "dark" : "light"];

  const moved = signal(untracked(controlling) ? TAKEOVER_MS : 0);
  let frame: number | undefined;
  let last = 0;
  let lastTapPos: { x: number; y: number } | null = null;

  const step = () => {
    frame = undefined;
    const now = Date.now();
    const target = controlling() ? TAKEOVER_MS : 0;
    const by = Math.min(50, now - last);
    last = now;
    const at = untracked(moved);
    if (at !== target) {
      moved.set(reduceMotion() ? target : clamp(at + (target > at ? by : -by), 0, TAKEOVER_MS));
    }
    if (untracked(moved) !== target) run();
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

  const setControl = (next: boolean) => {
    if (controlling() === next) return;
    controlling.set(next);
    const result = props.onControlChange?.(next ? "human" : "agent");
    if (result && typeof (result as Promise<boolean>).then === "function") {
      void (result as Promise<boolean>).then((accepted) => {
        if (accepted === false && controlling() === next) controlling.set(!next);
      });
    }
  };

  const triggerAction = (action: MobileToolbarAction) => {
    if (props.onAction) {
      props.onAction(action);
      return;
    }
    showToast(t("mobile.action.bridgePending", { action: actionLabel(action) }), { tone: "info" });
  };

  const hasFrame = () => Boolean(props.device.frameUri);
  const metaLine = () => mobileDeviceMetaLine(props.device);
  const connectionLabel = () => {
    if (!props.device.online) return t("mobile.state.offline");
    return hasFrame() ? t("mobile.state.live") : t("mobile.state.online");
  };

  return (
    <View testID="mobile-live-view" class="flex-1">
      <View
        testID="mobile-live-toolbar"
        class="h-10 flex-row items-center justify-center gap-1 px-3"
      >
        <Button
          testID="mobile-action-back"
          accessibilityLabel={t("mobile.action.back")}
          onPress={() => triggerAction("back")}
          style={{ borderCurve: "continuous" }}
          class={`h-[26px] flex-row items-center gap-1.5 rounded-[7px] px-2.5 ${FILL.idle}`}
        >
          <Icon name="arrow-left" size={12} tone="muted" />
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {t("mobile.action.back")}
          </Text>
        </Button>
        <Button
          testID="mobile-action-home"
          accessibilityLabel={t("mobile.action.home")}
          onPress={() => triggerAction("home")}
          style={{ borderCurve: "continuous" }}
          class={`h-[26px] flex-row items-center gap-1.5 rounded-[7px] px-2.5 ${FILL.idle}`}
        >
          <Canvas
            style={{ width: 13, height: 13 }}
            draw={(cx, size) => paintHomeActionIcon(cx, size, token("muted-foreground"))}
          />
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {t("mobile.action.home")}
          </Text>
        </Button>
        <Button
          testID="mobile-action-screenshot"
          accessibilityLabel={t("mobile.action.screenshot")}
          onPress={() => triggerAction("screenshot")}
          style={{ borderCurve: "continuous" }}
          class={`h-[26px] flex-row items-center gap-1.5 rounded-[7px] px-2.5 ${FILL.idle}`}
        >
          <Icon name="camera" size={12} tone="muted" />
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {t("mobile.action.screenshot")}
          </Text>
        </Button>
      </View>

      <View
        testID="mobile-live-stage"
        onLayout={(e) => {
          const { width, height } = e.bounds.size;
          if (width > 0 && height > 0) stageBox.set({ width, height });
        }}
        class="flex-1"
      >
        <If when={controlling()}>
          <Button
            testID="mobile-live-backdrop"
            accessibilityLabel={t("takeover.backdropLabel")}
            onPress={() => setControl(false)}
            class="absolute inset-0"
          >
            <View class="flex-1" />
          </Button>
        </If>

        <Canvas
          testID="mobile-takeover-canvas"
          class="absolute inset-0"
          style={{ pointerEvents: "none" }}
          draw={(cx, room) => paintTakeover(cx, stageForRoom(room).takeover, moved(), palette())}
        />

        <View
          style={{
            position: "absolute",
            left: stage().frame.x,
            top: stage().frame.y,
            width: stage().frame.w,
            height: stage().frame.h,
            borderRadius: stage().frame.r,
            borderCurve: "continuous",
            boxShadow: DOT_VIEWPORT_SHADOW,
            pointerEvents: "none",
          }}
        />

        <Canvas
          testID="mobile-bezel-canvas"
          style={{
            position: "absolute",
            left: stage().canvas.x,
            top: stage().canvas.y,
            width: stage().canvas.w,
            height: stage().canvas.h,
            pointerEvents: "none",
          }}
          draw={(cx) => paintPhoneBezel(cx, stage(), { os: props.device.os })}
        />

        <View
          testID="mobile-screen-viewport"
          style={{
            position: "absolute",
            left: stage().screen.x,
            top: stage().screen.y,
            width: stage().screen.w,
            height: stage().screen.h,
            borderRadius: stage().screen.r,
            borderCurve: "continuous",
            overflow: "hidden",
            backgroundColor: MOBILE_BEZEL_COLORS.screenGround,
          }}
        >
          <If when={hasFrame()}>
            <Image
              testID="mobile-live-frame"
              src={props.device.frameUri!}
              style={{ width: "100%", height: "100%", objectFit: "cover" }}
            />
          </If>

          <If when={!hasFrame()}>
            <View
              testID="mobile-standby-screen"
              class="flex-1 items-center justify-center px-5"
              style={{
                backgroundImage: `radial-gradient(ellipse at 50% 24%, ${MOBILE_BEZEL_COLORS.screenGlowTop}, ${MOBILE_BEZEL_COLORS.screenGlowBottom} 78%)`,
              }}
            >
              <View class="items-center gap-3">
                <View
                  style={{
                    width: 44,
                    height: 44,
                    borderRadius: 13,
                    borderCurve: "continuous",
                    backgroundColor: MOBILE_BEZEL_COLORS.screenPillBg,
                    borderWidth: 0.5,
                    borderColor: MOBILE_BEZEL_COLORS.screenPillBorder,
                  }}
                  class="items-center justify-center"
                >
                  <Icon name="smartphone" size={20} color={MOBILE_BEZEL_COLORS.statusInk} />
                </View>

                <View class="items-center gap-1">
                  <Text
                    class="text-center text-[14px] font-semibold"
                    style={{ color: MOBILE_BEZEL_COLORS.statusInk, numberOfLines: 2 }}
                  >
                    {props.device.name}
                  </Text>
                  <Text
                    class="text-center text-[11px]"
                    style={{ color: MOBILE_BEZEL_COLORS.statusMuted, numberOfLines: 1 }}
                  >
                    {metaLine()}
                  </Text>
                </View>

                <View
                  style={{
                    borderRadius: 999,
                    backgroundColor: MOBILE_BEZEL_COLORS.screenPillBg,
                    borderWidth: 0.5,
                    borderColor: MOBILE_BEZEL_COLORS.screenPillBorder,
                  }}
                  class="flex-row items-center gap-1.5 px-2.5 py-1"
                >
                  <StatusDot tone={props.device.online ? "running" : "neutral"} size={6} />
                  <Text
                    class="text-[11px] font-medium"
                    style={{ color: MOBILE_BEZEL_COLORS.statusInk, numberOfLines: 1 }}
                  >
                    {connectionLabel()}
                  </Text>
                </View>

                <Text
                  class="mt-1 text-center text-[11px]"
                  style={{ color: MOBILE_BEZEL_COLORS.statusSubtle, numberOfLines: 2 }}
                >
                  {props.device.online ? t("mobile.standby.bridgeHint") : t("mobile.standby.offlineHint")}
                </Text>
              </View>
            </View>
          </If>

          <If when={!controlling()}>
            <Button
              testID="mobile-live-takeover-overlay"
              accessibilityLabel={t("takeover.overlayLabel")}
              onPress={() => setControl(true)}
              class="absolute inset-0"
            >
              <View class="flex-1" />
            </Button>
          </If>

          <If when={controlling() && Boolean(props.onTap)}>
            <Button
              testID="mobile-screen-touch-surface"
              accessibilityLabel={props.device.name}
              class="absolute inset-0"
              onMouseUp={(e) => {
                const sw = Math.max(1, stage().screen.w);
                const sh = Math.max(1, stage().screen.h);
                lastTapPos = { x: clamp(e.position.x / sw, 0, 1), y: clamp(e.position.y / sh, 0, 1) };
              }}
              onPress={() => {
                const pos = lastTapPos ?? { x: 0.5, y: 0.5 };
                lastTapPos = null;
                props.onTap?.(pos.x, pos.y);
              }}
            >
              <View class="flex-1" />
            </Button>
          </If>

          <View
            testID="mobile-status-bar"
            style={{
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
              height: stage().statusBarH,
              pointerEvents: "none",
            }}
          >
            <View
              style={{
                position: "absolute",
                left: 16,
                top: stage().island.y + Math.round((stage().island.h - 12) / 2),
              }}
            >
              <Text
                class="text-[10px] font-semibold"
                style={{ color: MOBILE_BEZEL_COLORS.statusInk, numberOfLines: 1 }}
              >
                9:41
              </Text>
            </View>

            <If when={props.device.os === "ios"}>
              <View
                testID="mobile-cutout-dynamic-island"
                style={{
                  position: "absolute",
                  left: stage().island.x,
                  top: stage().island.y,
                  width: stage().island.w,
                  height: stage().island.h,
                  borderRadius: 999,
                  backgroundColor: MOBILE_BEZEL_COLORS.cutoutFill,
                  borderWidth: 0.5,
                  borderColor: MOBILE_BEZEL_COLORS.cutoutBorder,
                  overflow: "hidden",
                }}
              >
                <Canvas
                  style={{ width: stage().island.w, height: stage().island.h }}
                  draw={(cx, size) => paintCutoutLens(cx, size, "ios")}
                />
              </View>
            </If>

            <If when={props.device.os === "android"}>
              <View
                testID="mobile-cutout-punch-hole"
                style={{
                  position: "absolute",
                  left: Math.round(stage().punchHole.cx - stage().punchHole.r),
                  top: Math.round(stage().punchHole.cy - stage().punchHole.r),
                  width: Math.round(stage().punchHole.r * 2),
                  height: Math.round(stage().punchHole.r * 2),
                  borderRadius: 999,
                  backgroundColor: MOBILE_BEZEL_COLORS.cutoutFill,
                  borderWidth: 0.5,
                  borderColor: MOBILE_BEZEL_COLORS.cutoutBorder,
                  overflow: "hidden",
                }}
              >
                <Canvas
                  style={{
                    width: Math.round(stage().punchHole.r * 2),
                    height: Math.round(stage().punchHole.r * 2),
                  }}
                  draw={(cx, size) => paintCutoutLens(cx, size, "android")}
                />
              </View>
            </If>

            <View
              style={{
                position: "absolute",
                right: 14,
                top: stage().island.y + Math.round((stage().island.h - 10) / 2),
              }}
            >
              <Canvas
                style={{ width: 46, height: 10 }}
                draw={(cx, size) => paintStatusBarIcons(cx, size)}
              />
            </View>
          </View>

          <View
            style={{
              position: "absolute",
              bottom: 6,
              left: Math.round(stage().screen.w * 0.33),
              width: Math.round(stage().screen.w * 0.34),
              height: 3.5,
              borderRadius: 999,
              backgroundColor: MOBILE_BEZEL_COLORS.homeIndicator,
              pointerEvents: "none",
            }}
          />
        </View>

        <TakeoverSwitch
          testIDPrefix="mobile-live"
          seat={stage().seat}
          moved={moved()}
          controlling={controlling()}
          palette={palette()}
          onSelect={setControl}
        />
        <TakeoverHint
          testID="mobile-live-say"
          top={stage().hintTop}
          controlling={controlling()}
        />
      </View>
    </View>
  );
}
