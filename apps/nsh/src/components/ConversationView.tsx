import { type JSX, signal, View, type ViewRef, type ViewStyle } from "nsh";
import { uploadDroppedUris } from "../store/app-store";
import { footUnderDock } from "../lib/transcript-follow";
import type { Follow } from "../ui/follow-latest";
import { TopBarScroll } from "../ui/top-bar";
import { Composer, SelectionComment } from "./Composer";
import { type ComposerDesk, DeskHere } from "./ComposerDesk";
import { ComposerSuggestionPanel, createComposerSuggestions } from "./ComposerSuggestions";
import { LatestButton } from "./ConversationFind";
import { FileDropOverlay } from "./FileDropOverlay";

const NARROW_PX = 520;

export function ConversationView(props: {
  testID: string;
  scrollTestID: string;
  desk: ComposerDesk;
  follow: Follow;
  surface: "background" | "panel";
  placeholder: { wide: string; narrow: string };
  class?: string;
  reading?: boolean;
  start?: { lift: number };
  paddingTop?: number;
  scrollStyle?: ViewStyle;
  header?: JSX.Element;
  over?: JSX.Element;
  besideLatest?: JSX.Element;
  modelPicker?: JSX.Element;
  children?: JSX.Element;
}) {
  const { desk, follow } = props;
  const suggestions = createComposerSuggestions(desk);
  const pane = signal({ left: 0, width: 640 });
  const dropping = signal(false);
  let root: ViewRef | undefined;
  const narrow = () => pane().width < NARROW_PX;
  const lift = () => props.start?.lift ?? 0;
  const boxWidth = () => (props.start ? "max-w-[608px]" : "max-w-[820px]");
  const place = async () => {
    const at = await root?.measure();
    if (!at) return;
    const { width, height } = at.bounds.size;
    pane.set({ left: at.pagePosition.x, width });
    follow.onPane({ height, bottom: at.pagePosition.y + height });
  };

  return (
    <View
      testID={props.testID}
      ref={(ref) => {
        root = ref;
      }}
      onFileDragEnter={() => dropping.set(true)}
      onFileDragLeave={() => dropping.set(false)}
      onFileDrop={(e) => {
        dropping.set(false);
        void uploadDroppedUris(desk.files, e.uris);
      }}
      class={`flex-1 ${props.class ?? ""}`}
      onLayout={(e) => {
        pane.update((now) => ({ ...now, width: e.bounds.size.width }));
        follow.paneHeight.set(e.bounds.size.height);
        void place();
      }}
    >
      {props.header}
      <TopBarScroll
        testID={props.scrollTestID}
        surface={props.surface}
        foot={props.start || props.reading ? undefined : follow.dockHeight()}
        ref={follow.onScroller}
        onScroll={follow.onScroll}
        onPressDown={follow.onPressDown}
        onContentHeight={follow.onContentHeight}
        contentClass={`grow w-full max-w-[880px] self-center pb-5 ${narrow() ? "px-4" : "px-10"}`}
        contentStyle={{ ...follow.style, paddingTop: props.paddingTop ?? 4 }}
        style={props.scrollStyle}
      >
        <View
          selectable
          onSelectionChange={(e) => {
            if (e.dragging) return;
            const text = e.text.trim();
            desk.selection.set(text.length > 0 ? { text, pageBounds: e.pageBounds } : null);
          }}
          selectionMenu={[
            {
              label: "引用追问",
              symbol: "quote.bubble",
              onSelect: () => {
                const selected = desk.selection();
                if (!selected) return;
                desk.selection.set(null);
                desk.quote.set({ text: selected.text });
                desk.focus();
              },
            },
          ]}
          class="gap-4"
        >
          <DeskHere.Provider value={desk}>{props.children}</DeskHere.Provider>
        </View>
        <View
          onLayout={(e) => follow.onFoot({ width: e.bounds.size.width, top: e.bounds.origin.y })}
          style={{ height: props.reading ? 0 : footUnderDock(follow.dockHeight()) }}
        />
      </TopBarScroll>
      {props.over}
      <If when={!props.reading}>
        <SelectionComment desk={desk} area={pane()} />
        <ComposerSuggestionPanel
          testID={`${desk.prefix}composer-suggestions`}
          suggestions={suggestions}
          width={boxWidth()}
          bottom={lift() + follow.dockHeight() + 2}
          room={follow.paneHeight()}
        />
        <LatestButton testID={`${desk.prefix}scroll-to-latest`} shown={follow.farFromLatest()} bottom={follow.dockHeight() + 8} onPress={follow.toLatest}>
          {props.besideLatest}
        </LatestButton>
        <View
          onLayout={(e) => follow.onDock(e.bounds.size.height, desk.card() !== null)}
          style={{ position: "absolute", bottom: lift(), left: 0, right: 0, pointerEvents: "box-none" }}
          class={`pb-3 pt-1.5 ${narrow() ? "px-2.5" : "px-4"}`}
        >
          <View class={`w-full self-center ${boxWidth()}`}>
            <Composer desk={desk} placeholder={narrow() ? props.placeholder.narrow : props.placeholder.wide}>
              {props.modelPicker}
            </Composer>
          </View>
        </View>
      </If>
      <FileDropOverlay active={dropping()} />
    </View>
  );
}
