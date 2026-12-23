import { Scroll, type ScrollProps, type ScrollRef, signal, View } from "nsh";
import { hasNativeControls, NativeScrollBar } from "./native-controls";

const BAR_WIDTH = 16;
export const LIST_FADE = 24;

export function AppScroll(props: ScrollProps) {
  if (!hasNativeControls) return <Scroll {...props} fadingEdgeLength={props.fadingEdgeLength ?? LIST_FADE} />;
  const extent = signal(0);
  const offset = signal(0);
  let view: ScrollRef | undefined;
  return (
    <View class={props.class} style={props.style}>
      <Scroll
        testID={props.testID}
        ref={(r: ScrollRef) => {
          view = r;
          if (typeof props.ref === "function") props.ref(r);
        }}
        class="min-h-0 w-full shrink grow"
        contentClass={props.contentClass}
        fadingEdgeLength={props.fadingEdgeLength ?? LIST_FADE}
        scrollbar={false}
        onScroll={(e) => {
          extent.set(e.contentSize.height);
          offset.set(e.offset.y);
          props.onScroll?.(e);
        }}
      >
        {props.children}
      </Scroll>
      <NativeScrollBar
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: BAR_WIDTH }}
        extent={extent()}
        offset={offset()}
        inset={(props.scrollbarInset as { top?: number } | undefined)?.top ?? 0}
        onDrag={(e) => view?.scrollTo({ y: e.offset, animated: false })}
      />
    </View>
  );
}
