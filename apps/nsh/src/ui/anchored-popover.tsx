import { type AnimatedValue, type Bounds, cleanup, computed, context, createAnimatedValue, Easing, effect, type JSX, keymap, platform, reduceMotion, type Signal, signal, untracked, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { isPhone } from "../lib/phone";
import { hostWindow } from "./host-window";
import { computeAnchoredOrigin, FloatingSurface, OnGlass, POPOVER_VIEWPORT_MARGIN, type PopoverProps, PopoverWindow } from "./floating-primitives";
import { glassRefused, GrowingGlass, InPopupWindow, WarmGlass } from "./glass-fill";
import { PhoneSheet } from "./phone-sheet";

interface Shown {
  anchor: () => Bounds | undefined;
  popover: PopoverProps;
  close: () => void;
  grown: AnimatedValue;
  leaving: Signal<boolean>;
}

const GROW_MS = 380;
const SHRINK_MS = 200;
const GROWING = Easing.bezier(0.22, 1.18, 0.36, 1);
const SHRINKING = Easing.bezier(0.4, 0, 0.6, 1);
const POPOVER_CORNER = 20;

const LayerOfWindow = context<{ window: string; shown: Signal<Shown | null> } | null>(null);

const popoverInWindow = (): boolean => platform.os !== "macos" && !InPopupWindow() && LayerOfWindow()?.window === hostWindow().id;

export function OwnPopoverWindows(props: { children?: JSX.Element }) {
  return <LayerOfWindow.Provider value={null}>{props.children}</LayerOfWindow.Provider>;
}

export function PopoverRoot(props: { children?: JSX.Element }) {
  const layer = signal<Shown | null>(null);
  return (
    <LayerOfWindow.Provider value={{ window: hostWindow().id, shown: layer }}>
      {props.children}
      <WarmGlass />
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
  const menu = (): Bounds | null => {
    const at = origin();
    return at && height() > 0 ? { origin: { x: at.x, y: at.y }, size: { width: popover().width, height: height() } } : null;
  };
  const placed = computed(() => menu() !== null && Boolean(props.shown.anchor()));
  const grown = props.shown.grown;
  const drawn = signal(false);
  const onGlass = () => drawn() || glassRefused();
  effect(() => {
    if (!placed() || props.shown.leaving() || !onGlass()) return;
    if (reduceMotion()) grown.set(1);
    else void grown.timing(1, { duration: GROW_MS, easing: GROWING });
  });
  const contents = grown.interpolate({ inputRange: [0, 0.94, 1, 2], outputRange: [0, 0, 1, 1] });
  const settle = grown.interpolate({ inputRange: [0, 1, 2], outputRange: [0.9, 1, 1.06] });
  cleanup(keymap.bind({ escape: () => props.shown.close() }, { when: "always", overFocused: true }));
  return (
    <View class="absolute inset-0" style={{ pointerEvents: props.shown.leaving() ? "none" : "auto" }} onLayout={(e) => room.set(e.bounds.size)}>
      <Button
        testID="popover-outside"
        focusable={false}
        accessibilityElementsHidden
        onPressDown={() => !popover().holdOpen && props.shown.close()}
        class="absolute inset-0"
      />
      <If when={placed()}>
        <GrowingGlass button={props.shown.anchor()!} menu={menu()!} corner={POPOVER_CORNER} grown={grown} onReady={() => drawn.set(true)} />
      </If>
      <View style={{ position: "absolute", left: origin()?.x ?? 0, top: origin()?.y ?? 0, opacity: onGlass() ? contents : 0, transform: [{ scale: settle }], transformOrigin: "top" }}>
        <FloatingSurface
          preset="popover"
          bare
          testID={popover().testID}
          width={popover().width}
          fixedHeight={popover().fixedHeight}
          onLayout={(e) => height.set(e.bounds.size.height)}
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
      if (m) against.set({ origin: m.pagePosition, size: m.bounds.size });
    });
  };
  const grown = createAnimatedValue(0);
  const leaving = signal(false);
  const shown: Shown = { anchor: against, popover: props, close, grown, leaving };
  const leave = () => {
    if (untracked(layer) === shown) layer.set(null);
    grown.set(0);
    leaving.set(false);
  };
  effect(() => {
    if (props.open) {
      leaving.set(false);
      layer.set(shown);
      return;
    }
    if (untracked(layer) !== shown) return;
    if (untracked(reduceMotion)) return leave();
    leaving.set(true);
    void grown.timing(0, { duration: SHRINK_MS, easing: SHRINKING }).then(() => untracked(leaving) && leave());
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
