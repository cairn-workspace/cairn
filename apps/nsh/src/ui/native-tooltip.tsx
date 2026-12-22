import type { JSX, StyleProp, ViewRef, ViewStyle } from "nsh";
import { cleanup, context, effect, signal, Text, View } from "nsh";
import { currentWindow, isAvailable, type WindowRef } from "nsh/desktop";
import {
  computeAnchoredOrigin,
  FloatingSurface,
  FloatingWindow,
  type FloatingPlacement,
  type FloatingRect,
  shouldMovePopup,
} from "./floating-primitives";

export type TooltipPlacement = FloatingPlacement;
export type TooltipRect = FloatingRect;

export type TooltipBoundsInput = {
  contentBounds: TooltipRect;
  displayBounds: TooltipRect | null;
  trigger: { x: number; y: number; width: number; height: number };
  tooltipSize: { width: number; height: number };
  zoom: number;
  placement: TooltipPlacement;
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
    align: "center",
    offset: input.offset,
    margin: input.margin,
  });
}

export function NativeTooltip(props: {
  text?: string;
  keys?: readonly string[];
  content?: JSX.Element;
  placement?: TooltipPlacement;
  offset?: number;
  delay?: number;
  disabled?: boolean;
  zoom?: number;
  class?: string;
  style?: StyleProp<ViewStyle>;
  testID?: string;
  children: JSX.Element;
}) {
  const host = currentWindow();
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
      placed.set(false);
      lastAppliedOrigin = undefined;
      return;
    }
    const cached = lastTooltipSizes.get(cacheKey());
    if (cached && (measured().width === 0 || measured().height === 0)) {
      measured.set(cached);
    }
    placed.set(false);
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
        onMouseEnter={scheduleShow}
        onMouseLeave={() => hideNow(true)}
        onMouseMove={(e) => {
          if (e.pressedButton) hideNow(false);
        }}
        onMouseUp={() => hideNow(false)}
        class={props.class}
        style={props.style}
      >
        {props.children}
      </View>
      <FloatingWindow
        id={id}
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
        {({ phase }) => (
          <FloatingSurface
            preset="tooltip"
            testID={phase === "open" ? props.testID : undefined}
            maxWidth={300}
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
              <Text class="text-[12.5px] font-medium text-popover-foreground" style={{ numberOfLines: 1 }}>
                {props.text}
              </Text>
              <Each of={props.keys ?? []} key={(k, i) => `${i}:${k}`}>
                {(k) => (
                  <View
                    class="h-[18px] min-w-[18px] items-center justify-center rounded-[6px] border-[0.5px] border-foreground/[0.1] bg-foreground/[0.06] px-1"
                    style={{ borderCurve: "continuous" }}
                  >
                    <Text class="text-[11px] font-medium text-muted-foreground">{k()}</Text>
                  </View>
                )}
              </Each>
            </If>
          </FloatingSurface>
        )}
      </FloatingWindow>
    </>
  );
}
