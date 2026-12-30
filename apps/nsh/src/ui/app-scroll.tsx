import { untracked, Scroll, type ScrollProps, type ScrollRef, signal, View } from "nsh";
import { hasNativeControls, NativeScrollBar } from "./native-controls";
import { LIST_FADE_PX, scrollEdgeMask } from "./scroll-edge";

const BAR_WIDTH = 16;

export interface AppScrollProps extends ScrollProps {
  fadeEdges?: boolean | number;
  onScrollBarDrag?: (e: { offset: number; prevOffset: number }) => void;
}

export function AppScroll(props: AppScrollProps) {
  const fadeLength = () => (typeof props.fadeEdges === "number" ? props.fadeEdges : props.fadeEdges ? LIST_FADE_PX : 0);
  const offset = signal(0);
  const extent = signal(0);
  const viewHeight = signal(0);
  const below = () => Math.max(0, extent() - viewHeight() - offset());
  const toward = () => (props.horizontal ? "right" : "bottom");
  const along = (size: { width: number; height: number }) => (props.horizontal ? size.width : size.height);
  const maskStyle = () => (fadeLength() > 0 ? { maskImage: scrollEdgeMask(offset(), below(), viewHeight(), fadeLength(), toward()) } : undefined);
  const handleScroll: ScrollProps["onScroll"] = (e) => {
    extent.set(along(e.contentSize));
    viewHeight.set(along(e.size));
    offset.set(props.horizontal ? e.offset.x : e.offset.y);
    props.onScroll?.(e);
  };
  const content = () =>
    fadeLength() > 0 ? (
      <View
        class={props.contentClass}
        onLayout={(e) => { const next = along(e.bounds.size); if (untracked(extent) !== next) extent.set(next); }}
      >
        {props.children}
      </View>
    ) : (
      props.children
    );
  const resolvedContentClass = () => (fadeLength() > 0 ? undefined : props.contentClass);
  if (!hasNativeControls || props.horizontal) {
    const { fadeEdges: _fadeEdges, onScrollBarDrag: _onScrollBarDrag, ...scrollProps } = props;
    return (
      <Scroll
        {...scrollProps}
        bounces={props.horizontal ? props.bounces : (props.bounces ?? false)}
        contentClass={resolvedContentClass()}
        style={[props.style, maskStyle()]}
        onLayout={(e) => {
          const next = along(e.bounds.size); if (untracked(viewHeight) !== next) viewHeight.set(next);
          props.onLayout?.(e);
        }}
        onScroll={handleScroll}
      >
        {content()}
      </Scroll>
    );
  }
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
        style={maskStyle()}
        contentClass={resolvedContentClass()}
        bounces={props.bounces ?? false}
        fadingEdgeLength={props.fadingEdgeLength}
        scrollbar={false}
        keyboardShouldPersistTaps={props.keyboardShouldPersistTaps}
        onLayout={(e) => {
          const next = along(e.bounds.size); if (untracked(viewHeight) !== next) viewHeight.set(next);
          props.onLayout?.(e);
        }}
        onScroll={handleScroll}
        onWheel={props.onWheel}
        onScrollDragStart={props.onScrollDragStart}
        onScrollDragEnd={props.onScrollDragEnd}
        onMomentumStart={props.onMomentumStart}
        onMomentumEnd={props.onMomentumEnd}
        onScrollEnd={props.onScrollEnd}
      >
        {content()}
      </Scroll>
      <NativeScrollBar
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, width: BAR_WIDTH }}
        extent={extent()}
        offset={offset()}
        inset={(props.scrollbarInset as { top?: number } | undefined)?.top ?? 0}
        onDrag={(e) => {
          const prevOffset = untracked(offset);
          props.onScrollBarDrag?.({ offset: e.offset, prevOffset });
          view?.scrollTo({ y: e.offset, animated: false });
        }}
      />
    </View>
  );
}
