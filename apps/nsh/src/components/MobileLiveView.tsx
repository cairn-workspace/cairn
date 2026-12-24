import { Canvas, computed, Image, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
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
import { showToast } from "../store/app-store";
import { Icon } from "../ui/icons";
import { CONTROL_FILL, StatusDot } from "../ui/primitives";
import { FILL, MOBILE_BEZEL_COLORS, MOBILE_BEZEL_SHADOW } from "../ui/surface-tokens";

export interface MobileLiveViewProps {
  device: MobileDeviceTarget;
  initialControl?: MobileControlHolder;
  onAction?: (action: MobileToolbarAction) => void;
  onControlChange?: (holder: MobileControlHolder) => void;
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

function ControlSegment(props: {
  who: MobileControlHolder;
  label: string;
  icon: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Button
      testID={`mobile-control-${props.who}`}
      role="radio"
      accessibilityLabel={props.label}
      accessibilityState={{ checked: props.active }}
      onPress={props.onPress}
      style={{ borderCurve: "continuous" }}
      class={`h-[24px] flex-row items-center gap-1 rounded-full px-2.5 ${
        props.active ? "bg-primary" : FILL.idle
      }`}
    >
      <Icon name={props.icon} size={12} tone={props.active ? "primary-fg" : "muted"} />
      <Text
        class={`text-[11.5px] ${
          props.active ? "font-medium text-primary-foreground" : "text-muted-foreground"
        }`}
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </Button>
  );
}

export function MobileLiveView(props: MobileLiveViewProps) {
  const holder = signal<MobileControlHolder>(props.initialControl ?? "agent");
  const stageBox = signal({ width: 320, height: 620 });
  const stage = computed(() => computePhoneStage(stageBox().width, stageBox().height));

  const switchHolder = (next: MobileControlHolder) => {
    if (holder() === next) return;
    holder.set(next);
    props.onControlChange?.(next);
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
        class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-hairline px-3 py-2"
      >
        <View class="flex-row items-center gap-1">
          <Button
            testID="mobile-action-back"
            accessibilityLabel={t("mobile.action.back")}
            onPress={() => triggerAction("back")}
            style={{ borderCurve: "continuous" }}
            class={`h-[28px] w-[28px] items-center justify-center rounded-[7px] ${CONTROL_FILL}`}
          >
            <Icon name="arrow-left" size={15} tone="fg" />
          </Button>
          <Button
            testID="mobile-action-home"
            accessibilityLabel={t("mobile.action.home")}
            onPress={() => triggerAction("home")}
            style={{ borderCurve: "continuous" }}
            class={`h-[28px] w-[28px] items-center justify-center rounded-[7px] ${CONTROL_FILL}`}
          >
            <Canvas
              style={{ width: 15, height: 15 }}
              draw={(cx, size) => paintHomeActionIcon(cx, size, token("foreground"))}
            />
          </Button>
          <Button
            testID="mobile-action-screenshot"
            accessibilityLabel={t("mobile.action.screenshot")}
            onPress={() => triggerAction("screenshot")}
            style={{ borderCurve: "continuous" }}
            class={`h-[28px] w-[28px] items-center justify-center rounded-[7px] ${CONTROL_FILL}`}
          >
            <Icon name="camera" size={15} tone="fg" />
          </Button>
        </View>

        <View
          testID="mobile-control-toggle"
          role="radiogroup"
          accessibilityLabel={t("mobile.control.groupLabel")}
          class="h-[28px] flex-row items-center gap-0.5 rounded-full bg-foreground/[0.06] p-[2px]"
        >
          <ControlSegment
            who="agent"
            label={t("mobile.control.agent")}
            icon="bot"
            active={holder() === "agent"}
            onPress={() => switchHolder("agent")}
          />
          <ControlSegment
            who="human"
            label={t("mobile.control.human")}
            icon="user"
            active={holder() === "human"}
            onPress={() => switchHolder("human")}
          />
        </View>
      </View>

      <View
        testID="mobile-live-stage"
        onLayout={(e) => {
          const { width, height } = e.bounds.size;
          if (width > 0 && height > 0) stageBox.set({ width, height });
        }}
        class="flex-1 items-center justify-center px-3 py-3"
      >
        <View style={{ width: stage().canvas.w, height: stage().canvas.h, position: "relative" }}>
          <View
            style={{
              position: "absolute",
              left: stage().frame.x,
              top: stage().frame.y,
              width: stage().frame.w,
              height: stage().frame.h,
              borderRadius: stage().frame.r,
              borderCurve: "continuous",
              boxShadow: MOBILE_BEZEL_SHADOW,
              pointerEvents: "none",
            }}
          />

          <Canvas
            testID="mobile-bezel-canvas"
            style={{
              position: "absolute",
              left: 0,
              top: 0,
              width: stage().canvas.w,
              height: stage().canvas.h,
              pointerEvents: "none",
            }}
            draw={(cx) =>
              paintPhoneBezel(cx, stage(), {
                os: props.device.os,
                controlHolder: holder(),
              })
            }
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
                      width: 46,
                      height: 46,
                      borderRadius: 14,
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
                      class="text-center text-[14.5px] font-semibold"
                      style={{ color: MOBILE_BEZEL_COLORS.statusInk, numberOfLines: 2 }}
                    >
                      {props.device.name}
                    </Text>
                    <Text
                      class="text-center text-[11.5px]"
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
                    class="mt-1 text-center text-[10.5px]"
                    style={{ color: MOBILE_BEZEL_COLORS.statusSubtle, numberOfLines: 2 }}
                  >
                    {props.device.online ? t("mobile.standby.bridgeHint") : t("mobile.standby.offlineHint")}
                  </Text>
                </View>
              </View>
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
                  top: stage().island.y + Math.round((stage().island.h - 13) / 2),
                }}
              >
                <Text
                  class="text-[10.5px] font-semibold"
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
                  right: 13,
                  top: stage().island.y + Math.round((stage().island.h - 11) / 2),
                }}
              >
                <Canvas
                  style={{ width: 50, height: 11 }}
                  draw={(cx, size) => paintStatusBarIcons(cx, size)}
                />
              </View>
            </View>

            <View
              style={{
                position: "absolute",
                bottom: 7,
                left: Math.round(stage().screen.w * 0.33),
                width: Math.round(stage().screen.w * 0.34),
                height: 4,
                borderRadius: 999,
                backgroundColor: MOBILE_BEZEL_COLORS.homeIndicator,
                pointerEvents: "none",
              }}
            />
          </View>
        </View>
      </View>

      <View
        testID={`mobile-control-badge-${holder()}`}
        class="flex-row items-center justify-center gap-1.5 border-t-[0.5px] border-hairline px-3 py-2"
      >
        <StatusDot tone={holder() === "human" ? "accent" : "running"} size={6} />
        <Text class="text-[11.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {holder() === "human" ? t("mobile.control.statusHuman") : t("mobile.control.statusAgent")}
        </Text>
      </View>
    </View>
  );
}
