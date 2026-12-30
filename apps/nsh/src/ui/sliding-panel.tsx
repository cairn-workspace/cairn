import { type JSX, View } from "nsh";
import type { PanelSlide } from "./panel-slide";

export function SlidingPanel(props: {
  slide: PanelSlide;
  side: "left" | "right";
  width: number;
  expand?: PanelSlide;
  expandDelta?: number;
  children?: JSX.Element;
}) {
  const delta = () => props.expandDelta ?? 0;
  const expanding = () => Boolean(props.expand && props.expand.moving() && delta() > 0);
  return (
    <View
      class="flex-1"
      style={{
        opacity: props.side === "right" ? props.slide.fade() : 1,
        pointerEvents: props.slide.leaving() ? "none" : "auto",
        ...props.slide.panel(props.side === "left" ? -props.width : props.width),
      }}
    >
      <If when={props.expand} else={props.children}>
        {(expand) => (
          <View class="flex-1" style={expand().curtainCover(delta())}>
            <View class="flex-1" style={expand().curtainHold(delta())}>
              {props.children}
            </View>
            <If when={expanding()}>
              <View
                class="bg-border"
                style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 0.5, pointerEvents: "none", zIndex: 3 }}
              />
            </If>
          </View>
        )}
      </If>
    </View>
  );
}
