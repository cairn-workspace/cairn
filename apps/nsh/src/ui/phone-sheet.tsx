import { type JSX, View, windowSize } from "nsh";
import { Sheet } from "nsh/base";
import { barTop, footRoom } from "../lib/phone";
import { AppScroll } from "./app-scroll";

const TOP_GAP_PX = 12;

export function PhoneSheet(props: {
  testID?: string;
  label?: string;
  open: boolean;
  keepOnBackdropPress?: boolean;
  onClose: () => void;
  children?: JSX.Element;
}) {
  return (
    <Sheet
      open={props.open}
      closeOnSwipe
      closeOnBackdropPress={!props.keepOnBackdropPress}
      accessibilityLabel={props.label}
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/40"
      popupStyle={{ maxHeight: windowSize().height - barTop() - TOP_GAP_PX, borderCurve: "continuous" }}
      popupClass="rounded-t-[28px] bg-popover"
    >
      <View testID={props.testID} class="shrink">
        <View class="h-5 items-center justify-center">
          <View class="h-[5px] w-9 rounded-full bg-foreground/[0.2]" />
        </View>
        <AppScroll class="shrink" keyboardShouldPersistTaps="handled">
          {props.children}
          <View style={{ height: footRoom() }} />
        </AppScroll>
      </View>
    </Sheet>
  );
}
