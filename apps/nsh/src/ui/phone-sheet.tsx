import { colorScheme, type JSX, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import { barTop, footRoom } from "../lib/phone";
import { AppScroll } from "./app-scroll";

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
          ? { height: sheetHeight(), borderCurve: "continuous" }
          : { maxHeight: sheetHeight(), borderCurve: "continuous" }
      }
      popupClass={`rounded-t-[28px] ${props.surfaceClass ?? (dark() ? "bg-[#1C1C1E]" : "bg-popover")}`}
    >
      <View testID={props.testID} class={props.fullHeight ? "flex-1" : "shrink"}>
        <View class="h-5 items-center justify-center">
          <View class={`h-[5px] w-9 rounded-full ${dark() ? "bg-[#5A5A5E]" : "bg-foreground/[0.2]"}`} />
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
