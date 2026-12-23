import { type JSX, signal, View } from "nsh";
import { Dialog } from "nsh/base";
import { currentWindow, Window } from "nsh/desktop";
import { EscapeDismiss, FloatingSurface } from "./floating-primitives";
import { type MarkGate, MarksShown } from "./icons";
import { hasNativeControls, NativeSheet } from "./native-controls";
import { FLOATING_SHADOW } from "./surface-tokens";

const DRAWN_FRAME = {
  borderRadius: 22,
  borderCurve: "continuous",
  boxShadow: `0 0 0 0.5px #0000001f, ${FLOATING_SHADOW}`,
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

function SheetBody(props: { testID: string; label: string; width: number; onEscape: () => void; children?: JSX.Element }) {
  const ready = signal(false);
  const gate = markGate(() => ready.set(true));
  return (
    <MarksShown.Provider value={gate}>
      <View testID={props.testID} role="dialog" accessibilityLabel={props.label} onLayout={() => requestAnimationFrame(gate.settle)} style={{ width: props.width }} class="p-5">
        <NativeSheet ready={ready()} class="absolute left-0 top-0 h-px w-px" />
        <EscapeDismiss onEscape={props.onEscape} />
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
  onClose: () => void;
  children?: JSX.Element;
}) {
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
        backdropClass="bg-black/20"
        style={{ width: width(), backgroundColor: "transparent" }}
        class="my-auto self-center p-0"
      >
        <FloatingSurface preset="sheet" width={width()} class="p-5">
          {props.children}
        </FloatingSurface>
      </Dialog>
    );
  }
  if (hasNativeControls) {
    const host = currentWindow();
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
          closeOnEscape={false}
          closeOnPress={false}
          onClosePress={props.onClose}
          onOpenChange={(e) => {
            if (!e.open) props.onClose();
          }}
        >
          <SheetBody testID={props.testID} label={props.label} width={width()} onEscape={props.onClose}>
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
      backdropClass="bg-black/20"
      style={{ ...DRAWN_FRAME, width: width() }}
      class="my-auto self-center border-[0.5px] border-foreground/[0.08] bg-background p-5 dark:border-foreground/[0.16] dark:bg-popover"
    >
      {props.children}
    </Dialog>
  );
}
