import type { JSX, StyleProp, ViewRef, ViewStyle } from "nsh";
import { cleanup, context, effect, keymap, signal, untracked, View } from "nsh";
import { Button } from "nsh/base";
import { Window, type WindowCloseCause, type WindowRef } from "nsh/desktop";
import { hostWindow } from "./host-window";
import {
  FILL,
  floatingGlassSurfaceStyle,
  GLASS_PANE,
  isGlassPreset,
  mediaOverlayGlassStyle,
  popoverGlassStyle,
  SURFACE_PRESETS,
  type SurfacePreset,
  surfaceShellClass,
} from "./surface-tokens";
import { GlassFill, glassRefused, InPopupWindow } from "./glass-fill";

export const OnGlass = context(false);
export const OnDarkBackdrop = context(false);

export type FloatingPlacement = "top" | "bottom" | "left" | "right";
export type FloatingAlign = "start" | "center" | "end";

export interface FloatingRect {
  origin: { x: number; y: number };
  size: { width: number; height: number };
}

export interface AnchoredOriginInput {
  contentBounds: FloatingRect;
  displayBounds: FloatingRect | null;
  trigger: { x: number; y: number; width: number; height: number };
  size: { width: number; height: number };
  zoom: number;
  placement: FloatingPlacement;
  align: FloatingAlign;
  offset: number;
  margin: number;
}

export interface AnchoredOriginResult {
  x: number;
  y: number;
  placement: FloatingPlacement;
}

export function computeAnchoredOrigin(input: AnchoredOriginInput): AnchoredOriginResult {
  const z = input.zoom > 0 ? input.zoom : 1;
  const tx = input.contentBounds.origin.x + input.trigger.x * z;
  const ty = input.contentBounds.origin.y + input.trigger.y * z;
  const tw = input.trigger.width * z;
  const th = input.trigger.height * z;
  const w = input.size.width * z;
  const h = input.size.height * z;
  const gap = input.offset * z;

  const bounds = input.displayBounds ?? input.contentBounds;
  const minX = bounds.origin.x + input.margin;
  const maxX = bounds.origin.x + bounds.size.width - input.margin;
  const minY = bounds.origin.y + input.margin;
  const maxY = bounds.origin.y + bounds.size.height - input.margin;

  const spaceTop = ty - gap - minY;
  const spaceBottom = maxY - (ty + th + gap);
  const spaceLeft = tx - gap - minX;
  const spaceRight = maxX - (tx + tw + gap);

  let placement = input.placement;
  if (placement === "top" && spaceTop < h && spaceBottom >= h) {
    placement = "bottom";
  } else if (placement === "bottom" && spaceBottom < h && spaceTop >= h) {
    placement = "top";
  } else if (placement === "left" && spaceLeft < w && spaceRight >= w) {
    placement = "right";
  } else if (placement === "right" && spaceRight < w && spaceLeft >= w) {
    placement = "left";
  }

  let x = 0;
  let y = 0;
  if (placement === "top" || placement === "bottom") {
    if (input.align === "start") x = tx;
    else if (input.align === "end") x = tx + tw - w;
    else x = tx + (tw - w) / 2;
    y = placement === "top" ? ty - gap - h : ty + th + gap;
  } else {
    if (input.align === "start") y = ty;
    else if (input.align === "end") y = ty + th - h;
    else y = ty + (th - h) / 2;
    x = placement === "left" ? tx - gap - w : tx + tw + gap;
  }

  return {
    x: Math.round(Math.max(minX, Math.min(x, Math.max(minX, maxX - w)))),
    y: Math.round(Math.max(minY, Math.min(y, Math.max(minY, maxY - h)))),
    placement,
  };
}

const SCRIM_BOX: ViewStyle = {
  position: "absolute",
  top: 0,
  right: 0,
  bottom: 0,
  left: 0,
  pointerEvents: "none",
};

export function FrostedScrim(props: { testID?: string }) {
  return (
    <If
      when={glassRefused()}
      else={<View testID={props.testID} class="bg-background/15" style={[SCRIM_BOX, GLASS_PANE.scrim]} />}
    >
      <View testID={props.testID} class="bg-background/85" style={SCRIM_BOX} />
    </If>
  );
}

export function FloatingSurface(props: {
  preset: SurfacePreset;
  testID?: string;
  surfaceRef?: (ref: ViewRef) => void;
  width?: number;
  maxWidth?: number;
  fixedHeight?: number;
  zoom?: number;
  class?: string;
  style?: StyleProp<ViewStyle>;
  onLayout?: (e: { bounds: { size: { width: number; height: number } } }) => void;
  children?: JSX.Element;
}) {
  const z = () => props.zoom ?? 1;
  const onGlass = OnGlass() || isGlassPreset(props.preset);
  const presetStyle = SURFACE_PRESETS[props.preset];
  const hasExplicitSolidBg = () => Boolean(props.class?.includes("bg-popover"));
  const surfaceGlassStyle = (): ViewStyle => {
    if (!isGlassPreset(props.preset)) return {};
    const glass = floatingGlassSurfaceStyle(props.preset);
    if (!hasExplicitSolidBg()) return glass;
    const { backgroundColor: _ignoredBg, ...rest } = glass;
    return rest;
  };
  const propStyleObj = () => {
    const s = props.style;
    return s && !Array.isArray(s) && typeof s === "object" ? (s as ViewStyle) : undefined;
  };
  const propShadow = () => {
    const s = propStyleObj();
    return s && "boxShadow" in s ? s.boxShadow : undefined;
  };
  const innerPropsStyle = (): StyleProp<ViewStyle> => {
    const s = propStyleObj();
    if (!s || !("boxShadow" in s)) return props.style;
    const { boxShadow: _ignoredShadow, ...rest } = s;
    return rest;
  };
  const outerShadow = () => presetStyle.boxShadow ?? propShadow() ?? surfaceGlassStyle().boxShadow;
  const darkSurfaceStyle = () =>
    isGlassPreset(props.preset) && OnDarkBackdrop()
      ? { ...mediaOverlayGlassStyle(), glassEffect: presetStyle.glassEffect }
      : undefined;
  const innerGlassStyle = (): ViewStyle => {
    const style = { ...surfaceGlassStyle() };
    delete style.boxShadow;
    return style;
  };
  const hasShadow = () => Boolean(outerShadow());
  const stretchOuter = () =>
    props.width === undefined && (Boolean(presetStyle.boxShadow) || /\bw-full\b/.test(props.class ?? ""));
  const innerStyle: ViewStyle = { ...presetStyle };
  delete innerStyle.boxShadow;
  const overrideRadius = () => {
    const s = propStyleObj();
    if (s && "borderRadius" in s && typeof s.borderRadius === "number") {
      return s.borderRadius;
    }
    return presetStyle.borderRadius;
  };
  const widthStyle = () => (props.width !== undefined ? { width: props.width } : undefined);
  const maxWidthStyle = () => (props.maxWidth !== undefined ? { maxWidth: props.maxWidth } : undefined);
  const heightStyle = () => (props.fixedHeight !== undefined ? { height: props.fixedHeight } : undefined);
  const zoomStyle = () => (z() === 1 ? undefined : { transform: `scale(${z()})`, transformOrigin: "top left" });

  const clips = surfaceShellClass(props.preset).includes("overflow-hidden");

  if (!hasShadow() && !clips) {
    return (
      <View
        testID={props.testID}
        ref={(el) => props.surfaceRef?.(el)}
        onLayout={props.onLayout}
        class={`${surfaceShellClass(props.preset)} ${props.class ?? ""}`}
        style={[presetStyle, surfaceGlassStyle(), darkSurfaceStyle(), widthStyle(), maxWidthStyle(), heightStyle(), zoomStyle(), props.style]}
      >
        <If when={isGlassPreset(props.preset)}>
          <GlassFill corner={Number(overrideRadius() ?? 0)} />
        </If>
        <OnGlass.Provider value={onGlass}>{props.children}</OnGlass.Provider>
      </View>
    );
  }

  return (
    <View
      class={stretchOuter() ? "w-full" : undefined}
      style={[
        {
          boxShadow: outerShadow(),
          borderRadius: overrideRadius(),
          borderCurve: presetStyle.borderCurve,
        },
        widthStyle(),
        maxWidthStyle(),
        heightStyle(),
        zoomStyle(),
      ]}
    >
      <If when={clips && isGlassPreset(props.preset)}>
        <GlassFill corner={Number(overrideRadius() ?? 0)} />
      </If>
      <View
        testID={props.testID}
        ref={(el) => props.surfaceRef?.(el)}
        onLayout={props.onLayout}
        class={`${surfaceShellClass(props.preset)} ${props.class ?? ""}`}
        style={[innerStyle, innerGlassStyle(), darkSurfaceStyle(), innerPropsStyle()]}
      >
        <If when={!clips && isGlassPreset(props.preset)}>
          <GlassFill corner={Number(overrideRadius() ?? 0)} />
        </If>
        <OnGlass.Provider value={onGlass}>{props.children}</OnGlass.Provider>
      </View>
    </View>
  );
}

function EscapeDismiss(props: { onEscape: () => void }) {
  cleanup(keymap.bind({ escape: props.onEscape }, { when: "always" }));
  return null;
}

export function computeTrayPopoverOrigin(
  anchor: FloatingRect | null,
  size: { width: number; height: number },
  displayBounds: FloatingRect | null,
  margin = 10,
): { x: number; y: number } {
  const bounds = displayBounds;
  const minX = bounds ? bounds.origin.x + margin : margin;
  const maxX = bounds ? bounds.origin.x + bounds.size.width - margin : size.width + margin;
  const minY = bounds ? bounds.origin.y + margin : margin;
  const maxY = bounds ? bounds.origin.y + bounds.size.height - margin : size.height + margin;
  const rawX = anchor
    ? anchor.origin.x + (anchor.size.width - size.width) / 2
    : maxX - size.width;
  const rawY = anchor ? anchor.origin.y + anchor.size.height + 6 : minY + 6;
  return {
    x: Math.round(Math.max(minX, Math.min(rawX, Math.max(minX, maxX - size.width)))),
    y: Math.round(Math.max(minY, Math.min(rawY, Math.max(minY, maxY - size.height)))),
  };
}

export function cornerOf(preset: SurfacePreset): number {
  return Number(SURFACE_PRESETS[preset].borderRadius ?? 0);
}

export function FloatingWindow(props: {
  id: string;
  corner: number;
  parent?: WindowRef;
  open: boolean;
  width?: number;
  height?: number;
  defaultPosition?: { x: number; y: number };
  focusable?: boolean;
  activate?: boolean;
  pointerEvents?: "auto" | "none" | "box-none";
  closeOnBlur?: boolean;
  zoom?: number;
  visible?: boolean;
  onWindowRef?: (w: WindowRef) => void;
  onFocusChange?: (e: { focused: boolean }) => void;
  onOpenChange?: (e: { open: boolean; reason: WindowCloseCause }) => void;
  onEscape?: () => void;
  children?: JSX.Element;
}) {
  const z = () => (props.zoom && props.zoom > 0 ? props.zoom : 1);

  const size = () =>
    props.width && props.height && props.width > 0 && props.height > 0
      ? { width: Math.ceil(props.width * z()), height: Math.ceil(props.height * z()) }
      : undefined;

  return (
    <If when={props.open}>
      <Window
        id={props.id}
        kind="popup"
        level="floating"
        {...(props.parent ? { parent: props.parent } : {})}
        defaultPosition={props.defaultPosition}
        defaultSize={size()}
        frame="none"
        transparent
        shadow
        backdrop="none"
        focusable={props.focusable ?? true}
        activate={props.activate ?? true}
        pointerEvents={props.pointerEvents ?? "auto"}
        closeOnEscape={false}
        closeOnBlur={props.closeOnBlur ?? false}
        taskbar={false}
        sizeToContent
        ref={(w) => props.onWindowRef?.(w)}
        onFocusChange={props.onFocusChange}
        onOpenChange={props.onOpenChange}
      >
        <If when={props.onEscape}>
          <EscapeDismiss onEscape={props.onEscape!} />
        </If>
        <View
          testID="floating-window-frame"
          style={{
            alignItems: "flex-start",
            justifyContent: "flex-start",
            opacity: (props.visible ?? true) ? 1 : 0,
            overflow: "hidden",
            borderRadius: props.corner * z(),
            borderCurve: "continuous",
            ...(size() ?? {}),
          }}
        >
          <InPopupWindow.Provider value={true}>
            <OnGlass.Provider value={false}>{props.children}</OnGlass.Provider>
          </InPopupWindow.Provider>
        </View>
      </Window>
    </If>
  );
}

export function shouldMovePopup(
  prev: { x: number; y: number } | undefined,
  next: { x: number; y: number },
): boolean {
  if (!prev) return true;
  return Math.abs(next.x - prev.x) > 1 || Math.abs(next.y - prev.y) > 1;
}

export function NativePressButton(props: {
  testID?: string;
  accessibilityLabel?: string;
  active?: boolean;
  disabled?: boolean;
  class?: string;
  style?: ViewStyle;
  onPressDown?: () => void;
  onPress?: () => void;
  onHover?: () => void;
  ref?: (ref: ViewRef) => void;
  children?: JSX.Element;
}) {
  return (
    <Button
      ref={props.ref}
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onMouseEnter={() => props.onHover?.()}
      onPressDown={() => {
        if (props.disabled) return;
        props.onPressDown?.();
      }}
      onPress={() => {
        props.onPress?.();
      }}
      style={{ borderCurve: "continuous", ...props.style }}
      class={`${
        props.active ? FILL.selected : FILL.idle
      } active:bg-foreground/[0.14] ${props.class ?? ""}`}
    >
      {props.children}
    </Button>
  );
}

let popoverSerial = 0;
const REOPEN_GUARD_MS = 100;
export const POPOVER_VIEWPORT_MARGIN = 8;
const lastPopoverHeights = new Map<string, number>();
const lastPopoverOrigins = new Map<string, { x: number; y: number }>();

export type PopoverTrigger = {
  measure: JSX.Element;
  toggle: () => void;
  warmAnchor: () => void;
  open: boolean;
};

export interface PopoverProps {
  testID?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  zoom: number;
  width: number;
  estimatedHeight?: number;
  fixedHeight?: number;
  placement: "top" | "bottom";
  align: "start" | "center" | "end";
  offset: number;
  placeAgainst?: () => ViewRef | undefined;
  holdOpen?: boolean;
  trigger: (t: PopoverTrigger) => JSX.Element;
  children: JSX.Element;
}

export function PopoverWindow(props: PopoverProps) {

  const id = `popover-${++popoverSerial}`;
  let closedAt = 0;
  let lastToggledAt = 0;
  const close = () => {
    if (!props.open) return;
    closedAt = Date.now();
    props.onOpenChange(false);
  };
  const host = hostWindow();
  const heightKey = props.testID ?? id;
  let triggerBox: ViewRef | undefined;
  let popup: WindowRef | undefined;
  let lastAppliedOrigin: { x: number; y: number } | undefined;
  let lastEffectOpen = false;
  let lastEffectFixedH: number | undefined;
  const contentHeight = signal(
    props.fixedHeight ?? lastPopoverHeights.get(heightKey) ?? props.estimatedHeight ?? 0,
  );
  const cachedOrigin = signal<{ x: number; y: number } | undefined>(lastPopoverOrigins.get(heightKey));
  const placed = signal(false);

  const computeOrigin = (
    m: { pagePosition: { x: number; y: number }; bounds: { size: { width: number; height: number } } },
    content: { origin: { x: number; y: number }; size: { width: number; height: number } },
    height: number,
  ) =>
    computeAnchoredOrigin({
      contentBounds: content,
      displayBounds: host.state()?.display?.visibleBounds ?? null,
      trigger: {
        x: m.pagePosition.x,
        y: m.pagePosition.y,
        width: m.bounds.size.width,
        height: m.bounds.size.height,
      },
      size: { width: props.width, height },
      zoom: props.zoom,
      placement: props.placement,
      align: props.align,
      offset: props.offset,
      margin: POPOVER_VIEWPORT_MARGIN,
    });

  const warmAnchor = () => {
    void (async () => {
      const target = props.placeAgainst?.() ?? triggerBox;
      const content = host.state()?.contentBounds;
      const height =
        props.fixedHeight || contentHeight() || lastPopoverHeights.get(heightKey) || props.estimatedHeight || 0;
      if (!target || !content || height <= 0) return;
      const m = await target.measure();
      if (!m) return;
      const next = computeOrigin(m, content, height);
      lastPopoverOrigins.set(heightKey, next);
      if (shouldMovePopup(untracked(cachedOrigin), next)) cachedOrigin.set(next);
    })();
  };

  const toggle = () => {
    const now = Date.now();
    if (now - lastToggledAt < 60) return;
    lastToggledAt = now;
    if (props.open) close();
    else if (now - closedAt > REOPEN_GUARD_MS) {
      warmAnchor();
      props.onOpenChange(true);
    }
  };

  const place = async (overrideHeight?: number) => {
    const target = props.placeAgainst?.() ?? triggerBox;
    const content = host.state()?.contentBounds;
    const height =
      props.fixedHeight ||
      overrideHeight ||
      contentHeight() ||
      lastPopoverHeights.get(heightKey) ||
      props.estimatedHeight ||
      0;
    if (!content) {
      placed.set(true);
      return;
    }
    const m = await target?.measure();
    if (!m || !popup || height === 0) return;
    const next = computeOrigin(m, content, height);
    lastPopoverOrigins.set(heightKey, next);
    if (shouldMovePopup(untracked(cachedOrigin), next)) cachedOrigin.set(next);
    if (shouldMovePopup(lastAppliedOrigin, next)) {
      lastAppliedOrigin = next;
      popup.setBounds({ origin: next });
    }
    placed.set(true);
  };

  effect(() => {
    const isOpen = props.open;
    const fixedH = props.fixedHeight;
    if (isOpen === lastEffectOpen && fixedH === lastEffectFixedH) return;
    lastEffectOpen = isOpen;
    lastEffectFixedH = fixedH;
    if (!isOpen) {
      lastAppliedOrigin = undefined;
      lastToggledAt = 0;
      if (untracked(placed)) queueMicrotask(() => { if (!props.open) placed.set(false); });
    } else {
      const knownH = fixedH ?? lastPopoverHeights.get(heightKey) ?? props.estimatedHeight ?? 0;
      const needHeight = knownH > 0 && untracked(contentHeight) === 0;
      const knownOrigin = untracked(cachedOrigin) ?? lastPopoverOrigins.get(heightKey);
      const needPlaced = Boolean(knownOrigin && knownH > 0 && !untracked(placed));
      if (needHeight || needPlaced) {
        queueMicrotask(() => {
          if (!props.open) return;
          if (needHeight && untracked(contentHeight) === 0) contentHeight.set(knownH);
          if (needPlaced) placed.set(true);
        });
      }
      void place();
    }
  });

  const measure = (
    <View
      ref={(r) => {
        triggerBox = r;
        warmAnchor();
      }}
      onLayout={() => { if (!props.open || !lastAppliedOrigin) warmAnchor(); }}
      style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }}
    />
  );

  return (
    <>
      {props.trigger({ measure, toggle, warmAnchor, open: props.open })}
      <FloatingWindow
        id={id} corner={cornerOf("popover")}
        parent={host}
        open={props.open}
        width={props.width}
        height={props.fixedHeight ?? (contentHeight() || props.estimatedHeight)}
        defaultPosition={cachedOrigin() ?? lastPopoverOrigins.get(heightKey)}
        zoom={props.zoom}
        visible={placed()}
        onWindowRef={(w) => {
          popup = w;
          lastAppliedOrigin = cachedOrigin() ?? lastPopoverOrigins.get(heightKey);
          void place();
        }}
        onFocusChange={(e) => {
          if (!e.focused && !props.holdOpen) close();
        }}
        onOpenChange={(e) => {
          if (!e.open) close();
        }}
        onEscape={close}
      >
        <FloatingSurface
            preset="popover"
            testID={props.testID}
            width={props.width}
            fixedHeight={props.fixedHeight}
            zoom={props.zoom}
            style={popoverGlassStyle()}
            onLayout={(e) => {
              if (props.fixedHeight) return;
              const nextH = e.bounds.size.height;
              if (nextH > 0 && Math.abs(nextH - contentHeight()) > 1) {
                lastPopoverHeights.set(heightKey, nextH);
                contentHeight.set(nextH);
                void place(nextH);
              }
            }}
          >
            {props.children}
          </FloatingSurface>
      </FloatingWindow>
    </>
  );
}
