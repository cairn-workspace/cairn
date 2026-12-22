import { type JSX, View } from "nsh";
import { Dialog } from "nsh/base";
import { currentWindow, Window } from "nsh/desktop";
import { hasNativeControls, NativeSheet } from "./native-controls";

const DRAWN_FRAME = {
  borderRadius: 22,
  borderCurve: "continuous",
  boxShadow: "0 0 0 0.5px #0000001f, 0 24px 64px #00000038",
} as const;

export function AppSheet(props: {
  testID: string;
  open: boolean;
  label: string;
  width?: number;
  keepOnBackdropPress?: boolean;
  onClose: () => void;
  children?: JSX.Element;
}) {
  const width = () => props.width ?? 568;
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
          closeOnEscape
          onOpenChange={(e) => {
            if (!e.open) props.onClose();
          }}
        >
          <View testID={props.testID} role="dialog" accessibilityLabel={props.label} style={{ width: width() }} class="p-5">
            <NativeSheet class="absolute left-0 top-0 h-px w-px" />
            {props.children}
          </View>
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
