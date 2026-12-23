import { Scroll, type ScrollProps, type ScrollRef, signal, View } from "nsh";
import { hasNativeControls, NativeScrollBar } from "./native-controls";
import { LIST_FADE_PX, scrollEdgeMask } from "./scroll-edge";

const BAR_WIDTH = 16;

export interface AppScrollProps extends ScrollProps {
  fadeEdges?: boolean | number;
}

export function AppScroll(props: AppScrollProps) {
  const { fadeEdges, ...scrollProps } = props;
  const fadeLength = () => (typeof fadeEdges === "number" ? fadeEdges : fadeEdges ? LIST_FADE_PX : 0);
  const offset = signal(0);
  const extent = signal(0);
  const viewHeight = signal(0);
  const below = () => Math.max(0, extent() - viewHeight() - offset());
  const maskStyle = () => (fadeLength() > 0 ? { maskImage: scrollEdgeMask(offset(), below(), viewHeight(), fadeLength()) } : undefined);
  const handleScroll: ScrollProps["onScroll"] = (e) => {
    extent.set(e.contentSize.height);
    viewHeight.set(e.size.height);
    offset.set(e.offset.y);
    scrollProps.onScroll?.(e);
  };
  const content = () =>
    fadeLength() > 0 ? (
      <View
        class={scrollProps.contentClass}
        onLayout={(e) => extent.set(e.bounds.size.height)}
      >
        {scrollProps.children}
      </View>
    ) : (
      scrollProps.children
    );
  const resolvedContentClass = () => (fadeLength() > 0 ? undefined : scrollProps.contentClass);
  if (!hasNativeControls) {
    return (
      <Scroll
        {...scrollProps}
        contentClass={resolvedContentClass()}
        style={[scrollProps.style, maskStyle()]}
        onLayout={(e) => {
          viewHeight.set(e.bounds.size.height);
          scrollProps.onLayout?.(e);
        }}
        onScroll={handleScroll}
      >
        {content()}
      </Scroll>
    );
  }
  let view: ScrollRef | undefined;
  return (
    <View class={scrollProps.class} style={scrollProps.style}>
      <Scroll
        testID={scrollProps.testID}
        ref={(r: ScrollRef) => {
          view = r;
          if (typeof scrollProps.ref === "function") scrollProps.ref(r);
        }}
        class="min-h-0 w-full shrink grow"
        style={maskStyle()}
        contentClass={resolvedContentClass()}
        fadingEdgeLength={scrollProps.fadingEdgeLength}
        scrollbar={false}
        onLayout={(e) => {
          viewHeight.set(e.bounds.size.height);
          scrollProps.onLayout?.(e);
        }}
        onScroll={handleScroll}
      >
        {content()}
      </Scroll>
      <NativeScrollBar
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: BAR_WIDTH }}
        extent={extent()}
        offset={offset()}
        inset={(scrollProps.scrollbarInset as { top?: number } | undefined)?.top ?? 0}
        onDrag={(e) => view?.scrollTo({ y: e.offset, animated: false })}
      />
    </View>
  );
}
