import { type AnimatedValue, type Bounds, cleanup, computed, context, createAnimatedValue, Easing, effect, type JSX, keymap, platform, reduceMotion, type Signal, signal, untracked, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { isPhone } from "../lib/phone";
import { hostWindow } from "./host-window";
import { computeAnchoredOrigin, FloatingSurface, OnGlass, POPOVER_VIEWPORT_MARGIN, type PopoverProps, PopoverWindow } from "./floating-primitives";
import { GrowingGlass, growsAsGlass, InPopupWindow } from "./glass-fill";
import { PhoneSheet } from "./phone-sheet";

interface Shown {
  anchor: () => Bounds | undefined;
  popover: PopoverProps;
  close: () => void;
  height: Signal<number>;
}

interface Layer {
  window: string;
  shown: Signal<Shown | null>;
  leaving: Signal<boolean>;
  grown: AnimatedValue;
}

const GROW_MS = 380;
const SHRINK_MS = 200;
const WORDS_MS = 280;
const WORDS_AFTER_MS = 90;
const WORDS_BLUR = 8;
const GROWING = Easing.bezier(0.22, 1.18, 0.36, 1);
const SHRINKING = Easing.bezier(0.4, 0, 0.6, 1);
const POPOVER_CORNER = 20;

const LayerOfWindow = context<Layer | null>(null);

const popoverInWindow = (): boolean => platform.os !== "macos" && !InPopupWindow() && LayerOfWindow()?.window === hostWindow().id;

export function OwnPopoverWindows(props: { children?: JSX.Element }) {
  return <LayerOfWindow.Provider value={null}>{props.children}</LayerOfWindow.Provider>;
}

function menuBox({ anchor, popover, height }: Shown, room: Bounds["size"]): Bounds | null {
  const button = anchor();
  if (!button || height() <= 0) return null;
  const size = { width: popover.width, height: height() };
  const at = computeAnchoredOrigin({
    contentBounds: { origin: { x: 0, y: 0 }, size: room },
    displayBounds: { origin: { x: 0, y: 0 }, size: room },
    trigger: { ...button.origin, ...button.size },
    size,
    zoom: 1,
    placement: popover.placement,
    align: popover.align,
    offset: popover.offset,
    margin: POPOVER_VIEWPORT_MARGIN,
  });
  return { origin: { x: at.x, y: at.y }, size };
}

export function PopoverRoot(props: { children?: JSX.Element }) {
  const layer: Layer = { window: hostWindow().id, shown: signal<Shown | null>(null), leaving: signal(false), grown: createAnimatedValue(0) };
  const room = signal<Bounds["size"] | undefined>(undefined);
  const drawn = signal(false);
  const inWindow = platform.os !== "macos" && !isPhone;
  const menu = computed(() => {
    const shown = layer.shown();
    const size = room();
    return shown && size ? menuBox(shown, size) : null;
  });
  return (
    <LayerOfWindow.Provider value={layer}>
      {props.children}
      <If when={layer.shown()}>{(shown) => <Outside shown={shown()} leaving={layer.leaving()} onRoom={(size) => room.set(size)} />}</If>
      <If when={inWindow}>
        <GrowingGlass button={menu() ? layer.shown()!.anchor()! : null} menu={menu()} corner={POPOVER_CORNER} grown={layer.grown} onReady={() => drawn.set(true)}>
          <If when={layer.shown()}>{(shown) => <Rows shown={shown()} layer={layer} menu={menu()} onGlass={drawn() || !growsAsGlass()} />}</If>
        </GrowingGlass>
      </If>
    </LayerOfWindow.Provider>
  );
}

function Outside(props: { shown: Shown; leaving: boolean; onRoom: (size: Bounds["size"]) => void }) {
  cleanup(keymap.bind({ escape: () => props.shown.close() }, { when: "always", overFocused: true }));
  return (
    <View class="absolute inset-0" style={{ pointerEvents: props.leaving ? "none" : "auto" }} onLayout={(e) => props.onRoom(e.bounds.size)}>
      <Button
        testID="popover-outside"
        focusable={false}
        accessibilityElementsHidden
        onPressDown={() => !props.shown.popover.holdOpen && props.shown.close()}
        class="absolute inset-0"
      />
    </View>
  );
}

function Rows(props: { shown: Shown; layer: Layer; menu: Bounds | null; onGlass: boolean }) {
  const popover = () => props.shown.popover;
  const { grown, leaving } = props.layer;
  const ready = computed(() => props.menu !== null && props.onGlass);
  effect(() => {
    if (!ready() || leaving()) return;
    if (reduceMotion() || !growsAsGlass()) grown.set(1);
    else void grown.timing(1, { duration: GROW_MS, easing: GROWING });
  });
  const words = createAnimatedValue(0);
  const sharp = signal(false);
  const melting = () => growsAsGlass() && !reduceMotion();
  effect(() => {
    const showing = ready() && !leaving();
    if (untracked(melting)) {
      void words.timing(showing ? 1 : 0, showing ? { duration: WORDS_MS, delay: WORDS_AFTER_MS, easing: Easing.out(Easing.quad) } : { duration: SHRINK_MS / 2 });
    }
    const frame = requestAnimationFrame(() => sharp.set(showing));
    cleanup(() => cancelAnimationFrame(frame));
  });
  const settle = grown.interpolate({ inputRange: [0, 1, 2], outputRange: [0.9, 1, 1.06] });
  return (
    <View style={{ position: "absolute", left: props.menu?.origin.x ?? 0, top: props.menu?.origin.y ?? 0, opacity: !ready() ? 0 : melting() ? words : 1, filter: sharp() || !melting() ? "none" : `blur(${WORDS_BLUR}px)`, transitionProperty: "filter", transitionTimingFunction: "ease-out", transitionDuration: leaving() ? SHRINK_MS / 2 : WORDS_MS, transitionDelay: leaving() ? 0 : WORDS_AFTER_MS, transform: [{ scale: settle }], transformOrigin: "top", pointerEvents: leaving() ? "none" : "auto" }}>
      <FloatingSurface
        preset="popover"
        bare={growsAsGlass()}
        testID={popover().testID}
        width={popover().width}
        fixedHeight={popover().fixedHeight}
        onLayout={(e) => props.shown.height.set(e.bounds.size.height)}
      >
        <OnGlass.Provider value={false}>{popover().children}</OnGlass.Provider>
      </FloatingSurface>
    </View>
  );
}

function AnchoredPopover(props: PopoverProps) {
  const host = hostWindow();
  const { shown: layer, leaving, grown } = LayerOfWindow()!;
  const against = signal<Bounds | undefined>(undefined);
  let trigger: ViewRef | undefined;
  const close = () => props.open && props.onOpenChange(false);
  const warmAnchor = () => {
    const target = props.placeAgainst?.() ?? trigger;
    void target?.measure().then((m) => {
      if (m) against.set({ origin: m.pagePosition, size: m.bounds.size });
    });
  };
  const height = signal(untracked(() => props.fixedHeight ?? props.estimatedHeight ?? 0));
  const shown: Shown = { anchor: against, popover: props, close, height };
  const mine = () => untracked(layer) === shown;
  const leave = () => {
    if (!mine()) return;
    layer.set(null);
    grown.set(0);
    leaving.set(false);
  };
  effect(() => {
    if (props.open) {
      if (!mine()) grown.set(0);
      leaving.set(false);
      layer.set(shown);
      return;
    }
    if (!mine()) return;
    if (untracked(reduceMotion) || !untracked(growsAsGlass)) return leave();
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
