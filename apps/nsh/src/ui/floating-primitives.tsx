import type { JSX, StyleProp, ViewRef, ViewStyle } from "nsh";
import { cleanup, effect, keymap, signal, View } from "nsh";
import { Button } from "nsh/base";
import { Window, type WindowCloseCause, type WindowRef } from "nsh/desktop";
import {
  FLOATING_MOTION,
  SURFACE_PRESETS,
  type SurfacePreset,
  surfaceShellClass,
} from "./surface-tokens";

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

export type PresencePhase = "closed" | "open" | "exiting";

export function asymmetricPresenceStyle(
  phase: PresencePhase,
  exitMs: number = FLOATING_MOTION.exitMs,
): ViewStyle {
  if (phase === "open") {
    return {
      opacity: 1,
      transitionProperty: "opacity",
      transitionDuration: `${FLOATING_MOTION.enterMs}ms`,
    };
  }
  if (phase === "exiting") {
    return {
      opacity: 0,
      transitionProperty: "opacity",
      transitionDuration: `${exitMs}ms`,
      transitionTimingFunction: FLOATING_MOTION.exitEasing,
    };
  }
  return {
    opacity: 0,
    transitionProperty: "opacity",
    transitionDuration: `${FLOATING_MOTION.enterMs}ms`,
  };
}

export interface AsymmetricPresence {
  phase: () => PresencePhase;
  mounted: () => boolean;
  opacity: () => number;
  transitionStyle: () => ViewStyle;
  dispose: () => void;
}

export function createAsymmetricPresence(
  isOpen: () => boolean,
  exitMs: number = FLOATING_MOTION.exitMs,
  unmountBufferMs: number = exitMs + 15,
): AsymmetricPresence {
  const phase = signal<PresencePhase>(isOpen() ? "open" : "closed");
  let timer: ReturnType<typeof setTimeout> | null = null;

  const cancelTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const sync = (open: boolean) => {
    if (open) {
      cancelTimer();
      phase.set("open");
      return;
    }
    if (phase() === "open") {
      phase.set("exiting");
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!isOpen()) phase.set("closed");
      }, unmountBufferMs);
    }
  };

  effect(() => {
    sync(isOpen());
  });

  cleanup(cancelTimer);

  return {
    phase,
    mounted: () => phase() !== "closed",
    opacity: () => (phase() === "open" ? 1 : 0),
    transitionStyle: () => asymmetricPresenceStyle(phase(), exitMs),
    dispose: cancelTimer,
  };
}

export function FloatingSurface(props: {
  preset: SurfacePreset;
  testID?: string;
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
  return (
    <View
      testID={props.testID}
      onLayout={props.onLayout}
      class={`${surfaceShellClass(props.preset)} ${props.class ?? ""}`}
      style={[
        SURFACE_PRESETS[props.preset],
        props.width !== undefined ? { width: props.width } : undefined,
        props.maxWidth !== undefined ? { maxWidth: props.maxWidth } : undefined,
        props.fixedHeight !== undefined ? { height: props.fixedHeight } : undefined,
        z() === 1 ? undefined : { transform: `scale(${z()})`, transformOrigin: "top left" },
        props.style,
      ]}
    >
      {props.children}
    </View>
  );
}

function EscapeDismiss(props: { onEscape: () => void }) {
  cleanup(keymap.bind({ escape: props.onEscape }, { when: "always" }));
  return null;
}

export function FloatingWindow(props: {
  id: string;
  parent: WindowRef;
  open: boolean;
  width?: number;
  height?: number;
  defaultPosition?: { x: number; y: number };
  focusable?: boolean;
  activate?: boolean;
  pointerEvents?: "auto" | "none" | "box-none";
  zoom?: number;
  visible?: boolean;
  onWindowRef?: (w: WindowRef) => void;
  onFocusChange?: (e: { focused: boolean }) => void;
  onOpenChange?: (e: { open: boolean; reason: WindowCloseCause }) => void;
  onEscape?: () => void;
  children?: JSX.Element | ((info: { phase: PresencePhase }) => JSX.Element);
}) {
  const presence = createAsymmetricPresence(() => props.open);
  const z = () => (props.zoom && props.zoom > 0 ? props.zoom : 1);

  const size = () =>
    props.width && props.height && props.width > 0 && props.height > 0
      ? { width: Math.ceil(props.width * z()), height: Math.ceil(props.height * z()) }
      : undefined;

  const isVisible = () => (props.visible ?? true) && presence.phase() === "open";

  return (
    <If when={presence.mounted()}>
      <Window
        id={props.id}
        kind="popup"
        level="normal"
        parent={props.parent}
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
        closeOnBlur={false}
        taskbar={false}
        sizeToContent
        ref={(w) => props.onWindowRef?.(w)}
        onFocusChange={props.onFocusChange}
        onOpenChange={(e) => {
          if (presence.phase() !== "exiting") props.onOpenChange?.(e);
        }}
      >
        <If when={props.onEscape && presence.phase() === "open"}>
          <EscapeDismiss onEscape={props.onEscape!} />
        </If>
        <View
          style={{
            pointerEvents: presence.phase() === "exiting" ? "none" : undefined,
            alignItems: "flex-start",
            justifyContent: "flex-start",
            ...(size() ?? {}),
            ...(isVisible()
              ? {
                  opacity: 1,
                  transitionProperty: "opacity",
                  transitionDuration: `${FLOATING_MOTION.enterMs}ms`,
                }
              : {
                  opacity: 0,
                  transitionProperty: "opacity",
                  transitionDuration:
                    presence.phase() === "exiting" ? `${FLOATING_MOTION.exitMs}ms` : "0ms",
                  transitionTimingFunction: FLOATING_MOTION.exitEasing,
                }),
          }}
        >
          {typeof props.children === "function"
            ? props.children({ phase: presence.phase() })
            : props.children}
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
  const pressed = signal(false);
  return (
    <Button
      ref={props.ref}
      testID={props.testID}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onMouseEnter={() => props.onHover?.()}
      onMouseLeave={() => pressed.set(false)}
      onPressDown={() => {
        if (props.disabled) return;
        pressed.set(true);
        props.onPressDown?.();
      }}
      onPressUp={() => pressed.set(false)}
      onPress={() => {
        pressed.set(false);
        props.onPress?.();
      }}
      style={{ borderCurve: "continuous", ...props.style }}
      class={`${
        pressed()
          ? "bg-foreground/[0.11]"
          : props.active
            ? "bg-foreground/[0.08]"
            : "hover:bg-foreground/[0.06]"
      } ${props.class ?? ""}`}
    >
      {props.children}
    </Button>
  );
}
