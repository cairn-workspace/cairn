import { colorScheme, type JSX, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import { barTop, footRoom } from "../lib/phone";
import { AppScroll } from "./app-scroll";
import { PHONE_HIG_DARK } from "./surface-tokens";

const TOP_GAP_PX = 12;

export function PhoneSheet(props: {
  testID?: string;
  label?: string;
  open: boolean;
  fullHeight?: boolean;
  surfaceClass?: string;
  header?: JSX.Element;
  keepOnBackdropPress?: boolean;
  onClose: () => void;
  children?: JSX.Element;
}) {
  const dark = () => colorScheme() === "dark";
  const sheetHeight = () => windowSize().height - barTop() - TOP_GAP_PX;
  return (
    <Sheet
      open={props.open}
      closeOnSwipe
      closeOnBackdropPress={!props.keepOnBackdropPress}
      accessibilityLabel={props.label}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass={dark() ? "bg-black/60" : "bg-black/40"}
      popupStyle={
        props.fullHeight
          ? {
              height: sheetHeight(),
              borderCurve: "continuous",
              ...(props.surfaceClass || !dark() ? {} : { backgroundColor: PHONE_HIG_DARK.card }),
            }
          : {
              maxHeight: sheetHeight(),
              borderCurve: "continuous",
              ...(props.surfaceClass || !dark() ? {} : { backgroundColor: PHONE_HIG_DARK.card }),
            }
      }
      popupClass={`rounded-t-[28px] ${props.surfaceClass ?? "bg-popover"}`}
    >
      <View testID={props.testID} class={props.fullHeight ? "flex-1" : "shrink"}>
        <View class="h-5 items-center justify-center">
          <View
            class="h-[5px] w-9 rounded-full bg-foreground/[0.2]"
            style={dark() ? { backgroundColor: PHONE_HIG_DARK.grabber } : undefined}
          />
        </View>
        {props.header}
        <AppScroll class={props.fullHeight ? "flex-1" : "shrink"} keyboardShouldPersistTaps="handled">
          {props.children}
          <View style={{ height: footRoom() }} />
        </AppScroll>
      </View>
    </Sheet>
  );
}
