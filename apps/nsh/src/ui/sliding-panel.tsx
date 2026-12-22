import { type JSX, View } from "nsh";
import type { PanelSlide } from "./panel-slide";

export function SlidingPanel(props: { slide: PanelSlide; side: "left" | "right"; width: number; children?: JSX.Element }) {
  return (
    <View
      class="flex-1"
      style={{
        opacity: props.side === "right" ? props.slide.fade() : 1,
        pointerEvents: props.slide.leaving() ? "none" : "auto",
        ...props.slide.panel(props.side === "left" ? -props.width : props.width),
      }}
    >
      {props.children}
    </View>
  );
}
