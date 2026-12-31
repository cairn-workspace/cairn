import { OwnPopoverWindows } from "./anchored-popover";
import { cleanup, createMotion, Easing, type JSX, keymap, reduceMotion, signal, colorScheme, View } from "nsh";
import { Dialog } from "nsh/base";
import { Window } from "nsh/desktop";
import { isPhone } from "../lib/phone";
import { FloatingSurface } from "./floating-primitives";
import { type MarkGate, MarksShown } from "./icons";
import { hasNativeControls, NativeSheet } from "./native-controls";
import { PhoneSheet } from "./phone-sheet";
import { APP_SHEET_SHADOW } from "./surface-tokens";
import { hostWindow } from "./host-window";

const DRAWN_FRAME = {
  borderRadius: 22,
  borderCurve: "continuous",
  boxShadow: APP_SHEET_SHADOW,
} as const;

function markGate(onSettled: () => void): MarkGate & { settle: () => void } {
  let waiting = 0;
  const settle = () => {
    if (waiting === 0) onSettled();
  };
  return {
    settle,
    begin: () => {
      waiting += 1;
      let counted = true;
      return () => {
        if (!counted) return;
        counted = false;
        waiting -= 1;
        settle();
      };
    },
  };
}

function SheetEscapeKey(props: { onClose: () => void }) {
  cleanup(keymap.bind({ escape: () => props.onClose() }, { when: "always", overFocused: true }));
  return null;
}

function SheetBody(props: { testID: string; label: string; width: number; children?: JSX.Element }) {
  const ready = signal(false);
  const gate = markGate(() => ready.set(true));
  const quiet = reduceMotion();
  const enter = createMotion({ initial: { opacity: quiet ? 1 : 0.92, translateY: quiet ? 0 : -6 } });
  if (!quiet) {
    void enter.play({
      keyframes: { opacity: [0.92, 1], translateY: [-6, 0] },
      duration: 140,
      easing: Easing.out(Easing.cubic),
    });
  }
  return (
    <MarksShown.Provider value={gate}>
      <View
        testID={props.testID}
        role="dialog"
        accessibilityLabel={props.label}
        onLayout={() => requestAnimationFrame(gate.settle)}
        style={{ width: props.width, opacity: enter.opacity, transform: enter.transform }}
        class="p-5"
      >
        <NativeSheet ready={ready()} class="absolute left-0 top-0 h-px w-px" />
        {props.children}
      </View>
    </MarksShown.Provider>
  );
}

export function AppSheet(props: {
  testID: string;
  open: boolean;
  label: string;
  width?: number;
  glass?: boolean;
  keepOnBackdropPress?: boolean;
  onEscape?: () => void;
  onClose: () => void;
  children?: JSX.Element;
}) {
  if (isPhone) {
    return (
      <PhoneSheet testID={props.testID} label={props.label} open={props.open} keepOnBackdropPress={props.keepOnBackdropPress} onClose={props.onClose}>
        <View class="p-5">{props.children}</View>
      </PhoneSheet>
    );
  }
  const backdropClass = () => (colorScheme() === "dark" ? "bg-black/55" : "bg-black/20");
  const width = () => props.width ?? 568;
  if (props.glass) {
    return (
      <Dialog
        testID={props.testID}
        open={props.open}
        animation="fade"
        accessibilityLabel={props.label}
        closeOnBackdropPress={!props.keepOnBackdropPress}
        onOpenChange={(e) => {
          if (!e.open) props.onClose();
        }}
        backdropClass={backdropClass()}
        style={{ width: width(), backgroundColor: "transparent" }}
        class="my-auto self-center p-0"
      >
        <FloatingSurface preset="sheet" width={width()} class="p-5">
          <OwnPopoverWindows>
        <If when={props.open && Boolean(props.onEscape)}>
          <SheetEscapeKey onClose={() => props.onEscape?.()} />
        </If>
        {props.children}
      </OwnPopoverWindows>
        </FloatingSurface>
      </Dialog>
    );
  }
  if (hasNativeControls) {
    const host = hostWindow();
    return (
      <If when={props.open}>
        <Window
          id={props.testID}
          kind="dialog"
          parent={host}
          modal
          title={props.label}
          defaultPosition="parentCenter"
          defaultSize={{ width: width(), height: 320 }}
          titleBar={{ style: "hidden", controls: "app" }}
          resizable={false}
          sizeToContent
          onOpenChange={(e) => {
            if (!e.open) props.onClose();
          }}
        >
          <SheetEscapeKey onClose={props.onEscape ?? props.onClose} />
          <SheetBody testID={props.testID} label={props.label} width={width()}>
            {props.children}
          </SheetBody>
        </Window>
      </If>
    );
  }
  return (
    <Dialog
      testID={props.testID}
      open={props.open}
      animation="fade"
      accessibilityLabel={props.label}
      closeOnBackdropPress={!props.keepOnBackdropPress}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass={backdropClass()}
      style={{ ...DRAWN_FRAME, width: width() }}
      class="my-auto self-center border-[0.5px] border-foreground/[0.08] bg-background p-5 dark:border-foreground/[0.16] dark:bg-popover"
    >
      <OwnPopoverWindows>
        <If when={props.open && Boolean(props.onEscape)}>
          <SheetEscapeKey onClose={() => props.onEscape?.()} />
        </If>
        {props.children}
      </OwnPopoverWindows>
    </Dialog>
  );
}
