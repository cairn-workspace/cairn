import type { Bounds, JSX, StyleProp, ViewRef, ViewStyle } from "nsh";
import { cleanup, context, effect, signal, untracked, Text, View } from "nsh";
import { isPhone } from "../lib/phone";
import { KeyCaps } from "./key-cap";
import { isAvailable, type WindowRef } from "nsh/desktop";
import {
  computeAnchoredOrigin,
  cornerOf,
  FloatingSurface,
  FloatingWindow,
  type FloatingAlign,
  type FloatingPlacement,
  type FloatingRect,
  shouldMovePopup,
} from "./floating-primitives";
import { hostWindow } from "./host-window";

export type TooltipPlacement = FloatingPlacement;
export type TooltipRect = FloatingRect;

export type TooltipBoundsInput = {
  contentBounds: TooltipRect;
  displayBounds: TooltipRect | null;
  trigger: { x: number; y: number; width: number; height: number };
  tooltipSize: { width: number; height: number };
  zoom: number;
  placement: TooltipPlacement;
  align?: FloatingAlign;
  offset: number;
  margin: number;
};

export type TooltipBoundsResult = {
  x: number;
  y: number;
  placement: TooltipPlacement;
};

export const TooltipZoom = context<() => number>(() => 1);

const DEFAULT_DELAY_MS = 380;
const WARM_GLIDE_MS = 300;
const DEFAULT_OFFSET = 6;
const DEFAULT_MARGIN = 6;

let tooltipSerial = 0;
let pendingTimer: ReturnType<typeof setTimeout> | null = null;
let pendingOwnerId: string | null = null;
let lastClosedAt = 0;

const activeTooltipId = signal<string | null>(null);
const lastTooltipSizes = new Map<string, { width: number; height: number }>();

function clearPendingTimer() {
  if (pendingTimer !== null) {
    clearTimeout(pendingTimer);
    pendingTimer = null;
  }
  pendingOwnerId = null;
}

export function dismissNativeTooltip() {
  clearPendingTimer();
  if (activeTooltipId() !== null) {
    lastClosedAt = Date.now();
    activeTooltipId.set(null);
  }
}

export function computeTooltipBounds(input: TooltipBoundsInput): TooltipBoundsResult {
  return computeAnchoredOrigin({
    contentBounds: input.contentBounds,
    displayBounds: input.displayBounds,
    trigger: input.trigger,
    size: input.tooltipSize,
    zoom: input.zoom,
    placement: input.placement,
    align: input.align ?? "center",
    offset: input.offset,
    margin: input.margin,
  });
}

export function NativeTooltip(props: {
  text?: string;
  keys?: readonly string[];
  content?: JSX.Element;
  placement?: TooltipPlacement;
  align?: FloatingAlign;
  offset?: number;
  delay?: number;
  disabled?: boolean;
  maxWidth?: number;
  zoom?: number;
  class?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  onLayout?: (bounds: Bounds) => void;
  children: JSX.Element;
}) {
  if (isPhone) {
    return (
      <View onLayout={(e) => props.onLayout?.(e.bounds)} class={props.class} style={props.style}>
        {props.children}
      </View>
    );
  }
  const host = hostWindow();
  const inheritedZoom = TooltipZoom();
  const id = `tooltip-${++tooltipSerial}`;
  const isOpen = () => activeTooltipId() === id;
  const z = () => props.zoom ?? inheritedZoom() ?? 1;
  const cacheKey = () => `${props.text ?? ""}|${(props.keys ?? []).join(",")}`;

  let triggerRef: ViewRef | undefined;
  let tipWindow: WindowRef | undefined;
  let lastAppliedOrigin: { x: number; y: number } | undefined;
  let hovered = false;

  const measured = signal<{ width: number; height: number }>(
    lastTooltipSizes.get(cacheKey()) ?? { width: 0, height: 0 },
  );
  const placed = signal(false);

  const hasBody = () => Boolean(props.content || props.text);

  const hideNow = (recordGlide: boolean) => {
    hovered = false;
    if (pendingOwnerId === id) {
      clearPendingTimer();
    }
    if (activeTooltipId() === id) {
      if (recordGlide) lastClosedAt = Date.now();
      activeTooltipId.set(null);
    }
  };

  const showNow = () => {
    if (props.disabled || !hasBody()) return;
    clearPendingTimer();
    activeTooltipId.set(id);
  };

  const scheduleShow = () => {
    hovered = true;
    if (props.disabled || !hasBody()) return;
    const delayMs = props.delay ?? DEFAULT_DELAY_MS;
    const warm = activeTooltipId() !== null || Date.now() - lastClosedAt <= WARM_GLIDE_MS;
    if (warm || delayMs <= 0) {
      showNow();
      return;
    }
    clearPendingTimer();
    pendingOwnerId = id;
    pendingTimer = setTimeout(() => {
      pendingTimer = null;
      pendingOwnerId = null;
      if (hovered && !props.disabled && hasBody()) {
        activeTooltipId.set(id);
      }
    }, delayMs);
  };

  const place = async (overrideW?: number, overrideH?: number) => {
    const content = host.state()?.contentBounds;
    if (!content) {
      placed.set(true);
      return;
    }
    const m = await triggerRef?.measure();
    if (!m || !tipWindow) return;
    const w = overrideW ?? measured().width;
    const h = overrideH ?? measured().height;
    if (w <= 0 || h <= 0) return;
    const displayBounds = host.state()?.display?.visibleBounds ?? null;
    const pos = computeTooltipBounds({
      contentBounds: content,
      displayBounds,
      trigger: {
        x: m.pagePosition.x,
        y: m.pagePosition.y,
        width: m.bounds.size.width,
        height: m.bounds.size.height,
      },
      tooltipSize: { width: w, height: h },
      zoom: z(),
      placement: props.placement ?? "top",
      align: props.align,
      offset: props.offset ?? DEFAULT_OFFSET,
      margin: DEFAULT_MARGIN,
    });
    const next = { x: pos.x, y: pos.y };
    if (shouldMovePopup(lastAppliedOrigin, next)) {
      lastAppliedOrigin = next;
      tipWindow.setBounds({ origin: next });
    }
    placed.set(true);
  };

  effect(() => {
    if (props.disabled) hideNow(false);
  });

  effect(() => {
    if (!isOpen()) {
      lastAppliedOrigin = undefined;
      if (untracked(placed)) queueMicrotask(() => { if (!untracked(isOpen)) placed.set(false); });
      return;
    }
    const cached = lastTooltipSizes.get(cacheKey());
    const curMeasured = untracked(measured);
    const needMeasured = Boolean(cached && (curMeasured.width === 0 || curMeasured.height === 0));
    const needResetPlaced = untracked(placed);
    if (needMeasured || needResetPlaced) {
      queueMicrotask(() => {
        if (!untracked(isOpen)) return;
        if (needMeasured && cached) measured.set(cached);
        if (needResetPlaced) placed.set(false);
      });
    }
    void place();
  });

  if (isAvailable) {
    cleanup(
      host.on("focusChange", (e) => {
        if (!e.focused) hideNow(false);
      }),
    );
  }
  cleanup(() => hideNow(false));

  return (
    <>
      <View
        ref={(r) => {
          triggerRef = r;
        }}
        focusable={false}
        onLayout={(e) => props.onLayout?.(e.bounds)}
        onMouseEnter={scheduleShow}
        onMouseLeave={() => hideNow(true)}
        onMouseMove={(e) => {
          if (e.pressedButton) hideNow(false);
        }}
        onMouseUp={() => hideNow(false)}
        onContextMenu={() => hideNow(false)}
        class={props.class}
        style={props.style}
      >
        {props.children}
      </View>
      <View class="absolute h-0 w-0">
      <FloatingWindow
        id={id}
        corner={cornerOf("tooltip")}
        parent={host}
        open={isOpen()}
        width={measured().width > 0 ? measured().width : undefined}
        height={measured().height > 0 ? measured().height : undefined}
        focusable={false}
        activate={false}
        pointerEvents="none"
        zoom={z()}
        visible={placed()}
        onWindowRef={(w) => {
          tipWindow = w;
          void place();
        }}
      >
        <FloatingSurface
            preset="tooltip"
            testID={props.testID}
            maxWidth={props.maxWidth ?? 300}
            zoom={z()}
            onLayout={(e) => {
              const nextW = Math.ceil(e.bounds.size.width);
              const nextH = Math.ceil(e.bounds.size.height);
              if (nextW <= 0 || nextH <= 0) return;
              const prev = measured();
              if (Math.abs(nextW - prev.width) > 1 || Math.abs(nextH - prev.height) > 1) {
                const next = { width: nextW, height: nextH };
                measured.set(next);
                if (!props.content) {
                  lastTooltipSizes.set(cacheKey(), next);
                }
              }
              void place(nextW, nextH);
            }}
            class="self-start flex-row items-center gap-1.5 px-3 py-[5.5px]"
          >
            <If when={Boolean(props.content)}>{props.content}</If>
            <If when={!props.content}>
              <Text class="shrink text-[12px] leading-[17px] font-medium text-popover-foreground" style={{ numberOfLines: 5 }}>
                {props.text}
              </Text>
              <If when={props.keys}>{(keys) => <KeyCaps keys={keys()} />}</If>
            </If>
          </FloatingSurface>
      </FloatingWindow>
      </View>
    </>
  );
}
