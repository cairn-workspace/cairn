import { type Bounds, cleanup, computed, context, effect, type JSX, keymap, type Signal, signal, untracked, View, type ViewRef } from "nsh";
import { usesMacWindowChrome } from "../lib/platform/index";
import { Button } from "nsh/base";
import { isPhone } from "../lib/phone";
import { hostWindow } from "./host-window";
import { computeAnchoredOrigin, FloatingSurface, OnGlass, POPOVER_VIEWPORT_MARGIN, type PopoverProps, PopoverWindow } from "./floating-primitives";
import { InPopupWindow } from "./glass-fill";
import { PhoneSheet } from "./phone-sheet";

interface Shown {
  anchor: () => Bounds | undefined;
  popover: PopoverProps;
  close: () => void;
}

const LayerOfWindow = context<{ window: string; shown: Signal<Shown | null> } | null>(null);

const popoverInWindow = (): boolean => !usesMacWindowChrome() && !InPopupWindow() && LayerOfWindow()?.window === hostWindow().id;

export function OwnPopoverWindows(props: { children?: JSX.Element }) {
  return <LayerOfWindow.Provider value={null}>{props.children}</LayerOfWindow.Provider>;
}

export function PopoverRoot(props: { children?: JSX.Element }) {
  const layer = signal<Shown | null>(null);
  return (
    <LayerOfWindow.Provider value={{ window: hostWindow().id, shown: layer }}>
      {props.children}
      <If when={layer()}>{(shown) => <PopoverLayer shown={shown()} />}</If>
    </LayerOfWindow.Provider>
  );
}

function PopoverLayer(props: { shown: Shown }) {
  const popover = () => props.shown.popover;
  const room = signal<Bounds["size"] | undefined>(undefined);
  const height = signal(untracked(() => popover().fixedHeight ?? popover().estimatedHeight ?? 0));
  const origin = computed(() => {
    const anchor = props.shown.anchor();
    const size = room();
    if (!anchor || !size) return null;
    return computeAnchoredOrigin({
      contentBounds: { origin: { x: 0, y: 0 }, size },
      displayBounds: { origin: { x: 0, y: 0 }, size },
      trigger: { ...anchor.origin, ...anchor.size },
      size: { width: popover().width, height: height() },
      zoom: 1,
      placement: popover().placement,
      align: popover().align,
      offset: popover().offset,
      margin: POPOVER_VIEWPORT_MARGIN,
    });
  });
  cleanup(keymap.bind({ escape: () => props.shown.close() }, { when: "always", overFocused: true }));
  return (
    <View class="absolute inset-0" onLayout={(e) => { const prev = untracked(room); const next = e.bounds.size; if (!prev || prev.width !== next.width || prev.height !== next.height) room.set({ width: next.width, height: next.height }); }}>
      <Button
        testID="popover-outside"
        focusable={false}
        accessibilityElementsHidden
        onPressDown={() => !popover().holdOpen && props.shown.close()}
        class="absolute inset-0"
      />
      <View style={{ position: "absolute", left: origin()?.x ?? 0, top: origin()?.y ?? 0, opacity: origin() ? 1 : 0 }}>
        <FloatingSurface
          preset="popover"
          testID={popover().testID}
          width={popover().width}
          fixedHeight={popover().fixedHeight}
          onLayout={(e) => { const next = e.bounds.size.height; if (untracked(height) !== next) height.set(next); }}
        >
          <OnGlass.Provider value={false}>{popover().children}</OnGlass.Provider>
        </FloatingSurface>
      </View>
    </View>
  );
}

function AnchoredPopover(props: PopoverProps) {
  const host = hostWindow();
  const layer = LayerOfWindow()!.shown;
  const against = signal<Bounds | undefined>(undefined);
  let trigger: ViewRef | undefined;
  const close = () => props.open && props.onOpenChange(false);
  const warmAnchor = () => {
    const target = props.placeAgainst?.() ?? trigger;
    void target?.measure().then((m) => {
      if (m) { const prev = untracked(against); if (!prev || prev.origin.x !== m.pagePosition.x || prev.origin.y !== m.pagePosition.y || prev.size.width !== m.bounds.size.width || prev.size.height !== m.bounds.size.height) against.set({ origin: m.pagePosition, size: m.bounds.size }); }
    });
  };
  const shown: Shown = { anchor: against, popover: props, close };
  const leave = () => {
    if (untracked(layer) === shown) layer.set(null);
  };
  effect(() => {
    const open = props.open;
    if (open) {
      if (untracked(layer) !== shown) queueMicrotask(() => { if (untracked(() => props.open)) layer.set(shown); });
    } else if (untracked(layer) === shown) {
      queueMicrotask(leave);
    }
  });
  effect(() => {
    host.state();
    if (props.open && props.zoom) warmAnchor();
  });
  cleanup(leave);
  const measure = (
    <View ref={(r) => (trigger = r)} onLayout={() => props.open && warmAnchor()} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }} />
  );
  return <>{props.trigger({ measure, toggle: () => props.onOpenChange(!props.open), warmAnchor, open: props.open })}</>;
}

function PhonePopover(props: PopoverProps) {
  return (
    <>
      {props.trigger({
        measure: <></>,
        toggle: () => props.onOpenChange(!props.open),
        warmAnchor: () => {},
        open: props.open,
      })}
      <PhoneSheet testID={props.testID} open={props.open} onClose={() => props.onOpenChange(false)}>
        <View style={props.fixedHeight ? { height: props.fixedHeight } : undefined}>{props.children}</View>
      </PhoneSheet>
    </>
  );
}

export function NativePopover(props: PopoverProps) {
  if (isPhone) return <PhonePopover {...props} />;
  return popoverInWindow() ? <AnchoredPopover {...props} /> : <PopoverWindow {...props} />;
}
