import { cleanup, computed, effect, type JSX, keymap, signal, Text, token, untracked, View } from "nsh";
import { Button, Input, TextView, type TextViewBlock, type TextViewDocument, type TextViewProps, type TextViewRef } from "nsh/base";
import { type FindBlock, hitsIn, stepHit } from "../lib/conversation-find";
import { ComposerMark, Icon } from "../ui/icons";
import { FloatingSurface } from "../ui/floating-primitives";
import { FILL, SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";

const open = signal(false);
const query = signal("");
const index = signal(0);
const blocksOf = signal<() => FindBlock[]>(() => []);
const searched = signal(false);
const matchStyles = () => ({
  searchMatch: { backgroundColor: token("search-match") },
  currentSearchMatch: { backgroundColor: token("search-match-current") },
});
const BAR_PX = 36;
const BAR_GAP_PX = 8;
const views = new Map<string, Pick<TextViewRef, "revealRange">>();
let field: { focus(): void; selectAll(): void } | undefined;

const hits = computed(() => (open() ? hitsIn(blocksOf()(), query()) : []));
const current = () => hits()[Math.min(index(), hits().length - 1)] ?? null;

export const findBarRoom = () => (searched() ? BAR_PX + BAR_GAP_PX : 0);

const revealCurrent = () => {
  const hit = current();
  if (!hit) return;
  searched.set(true);
  setTimeout(() => views.get(hit.key)?.revealRange(hit), 0);
};

export function openFind() {
  if (open()) {
    field?.focus();
    field?.selectAll();
    return;
  }
  open.set(true);
}

export function showMessage(messageId: string, words: string) {
  const own = (hit: { key: string }) => hit.key === messageId || hit.key.startsWith(`${messageId}:`);
  open.set(true);
  for (const wanted of [words, ...words.split(/\s+/)]) {
    query.set(wanted);
    const at = hits().findIndex(own);
    if (at < 0) continue;
    index.set(at);
    revealCurrent();
    return;
  }
  closeFind();
}

export function closeFind() {
  open.set(false);
  query.set("");
  index.set(0);
}

export function stepFind(by: number) {
  if (!open()) {
    openFind();
    return;
  }
  index.set(stepHit(Math.min(index(), Math.max(0, hits().length - 1)), by, hits().length));
  revealCurrent();
}

const search = (value: string) => {
  query.set(value);
  index.set(0);
  revealCurrent();
};

export const REPLY_MARKDOWN = { preserveLineBreaks: true } as const;

export function markdownText(markdown: string): string {
  return TextView.plainText(TextView.parse(markdown, REPLY_MARKDOWN));
}

function documentOf(text: string): TextViewDocument {
  const content = text.split("\n").flatMap((line, i) => [
    ...(i > 0 ? [{ type: "break" as const }] : []),
    { type: "text" as const, text: line },
  ]);
  return { blocks: [{ type: "paragraph", content }] };
}

const SPOKEN_MARK = { type: "custom" as const, name: "spoken" };

function markFirstWords(blocks: readonly TextViewBlock[]): TextViewBlock[] {
  const [first, ...rest] = blocks;
  if (first?.type === "paragraph" || first?.type === "heading") return [{ ...first, content: [SPOKEN_MARK, ...first.content] }, ...rest];
  if (first?.type === "list" && first.items[0]) {
    const [item, ...items] = first.items;
    return [{ ...first, items: [{ ...item, children: markFirstWords(item!.children) }, ...items] }, ...rest];
  }
  return [{ type: "paragraph", content: [SPOKEN_MARK] }, ...blocks];
}

const spokenDocument = (document: TextViewDocument): TextViewDocument => ({ ...document, blocks: markFirstWords(document.blocks) });

function SpokenMark() {
  return (
    <View testID="spoken-mark" accessibilityLabel="语音" class="pr-1" style={{ transform: [{ translateY: 1.5 }] }}>
      <ComposerMark name="talk" tone="muted" size={14} />
    </View>
  );
}

export function plainFindText(text: string): string {
  return TextView.plainText(documentOf(text));
}

export function FindableText(props: { findKey?: string; markdown?: string; plain?: string; spoken?: boolean; class: string } & Omit<TextViewProps, "markdown" | "document" | "class">) {
  const own = () => hits().filter((hit) => hit.key === props.findKey);
  const at = () => {
    const hit = current();
    return hit?.key === props.findKey ? own().indexOf(hit) : null;
  };
  const written = () => (props.plain === undefined ? TextView.parse(props.markdown ?? "", REPLY_MARKDOWN) : documentOf(props.plain));
  const document = () => (props.spoken ? spokenDocument(written()) : props.plain === undefined ? undefined : written());
  const before = () => (props.spoken ? TextView.plainText(spokenDocument(written())).length - TextView.plainText(written()).length : 0);
  const shown = <T extends { start: number; end: number }>(hit: T): T => ({ ...hit, start: hit.start + before(), end: hit.end + before() });
  cleanup(() => {
    if (props.findKey) views.delete(props.findKey);
  });
  return (
    <View>
      <If when={props.plain !== undefined && own().length === 0 && !props.spoken}>
        <Text class={props.class}>{props.plain}</Text>
      </If>
      <If when={props.plain === undefined || own().length > 0 || props.spoken}>
        <TextView
          ref={(view) => {
            if (props.findKey) views.set(props.findKey, { revealRange: (hit) => view.revealRange(shown(hit)) });
          }}
          markdown={props.spoken ? undefined : props.markdown}
          document={document()}
          renderCustom={props.spoken ? () => <SpokenMark /> : undefined}
          options={props.options}
          links={props.links}
          selectable={props.selectable}
          contextMenu={props.contextMenu}
          onContextMenuSelect={props.onContextMenuSelect}
          searchMatches={own().map(shown)}
          currentSearchMatch={at()}
          styles={matchStyles()}
          class={props.class}
        />
      </If>
    </View>
  );
}

function FindButton(props: { testID: string; label: string; icon: string; disabled?: boolean; onPress: () => void }) {
  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled}
      onPress={props.onPress}
      class={`h-6 w-6 items-center justify-center rounded-full ${props.disabled ? "opacity-40" : FILL.press}`}
    >
      <Icon name={props.icon} size={props.icon === "close" ? 12 : 16} tone="muted" />
    </Button>
  );
}

function FindBar(props: { onClose: () => void }) {
  const close = () => {
    closeFind();
    props.onClose();
  };
  cleanup(
    keymap.bind(
      {
        escape: close,
        "shift+enter": () => stepFind(-1),
        "mod+g": () => stepFind(1),
        "mod+shift+g": () => stepFind(-1),
      },
      { when: "always", overFocused: true },
    ),
  );
  const count = () => {
    if (query().trim().length === 0) return "";
    return hits().length === 0 ? "无结果" : `${Math.min(index(), hits().length - 1) + 1}/${hits().length}`;
  };
  return (
    <View
      testID="find-bar"
      role="search"
      style={{ ...SURFACE_PRESETS.capsule, position: "absolute", top: TOP_BAR_HEIGHT + BAR_GAP_PX, height: BAR_PX, right: 12, zIndex: 2 }}
      class={`w-[280px] flex-row items-center gap-2 pl-3.5 pr-1.5 ${surfaceShellClass("capsule")}`}
    >
      <Input
        testID="find-input"
        ref={(ref) => {
          field = ref;
        }}
        autoFocus
        value={query()}
        placeholder="在对话中查找"
        accessibilityLabel="在对话中查找"
        onChange={(e) => search(e.value)}
        onSubmit={() => stepFind(1)}
        submitBehavior="submit"
        class="h-6 min-w-0 flex-1 text-body text-foreground"
      />
      <Text testID="find-count" class="shrink-0 text-note text-muted-foreground tabular-nums">{count()}</Text>
      <View class="shrink-0 flex-row items-center">
        <FindButton testID="find-previous" label="上一个" icon="chevron-up" disabled={hits().length === 0} onPress={() => stepFind(-1)} />
        <FindButton testID="find-next" label="下一个" icon="chevron-down" disabled={hits().length === 0} onPress={() => stepFind(1)} />
        <View class="mx-1 h-3.5 w-px bg-hairline" />
        <FindButton testID="find-close" label="关闭查找" icon="close" onPress={close} />
      </View>
    </View>
  );
}

export function ConversationFind(props: { conversation: string; blocks: () => FindBlock[]; onClose: () => void }) {
  blocksOf.set(props.blocks);
  effect(() => {
    void props.conversation;
    untracked(closeFind);
    searched.set(false);
  });
  cleanup(closeFind);
  return (
    <If when={open()}>
      <FindBar onClose={props.onClose} />
    </If>
  );
}

export function LatestButton(props: { testID: string; shown: boolean; bottom: number; onPress: () => void; children?: JSX.Element }) {
  return (
    <View
      style={{ position: "absolute", left: 0, right: 0, bottom: props.bottom, pointerEvents: "box-none" }}
      class="flex-row items-center justify-center gap-2"
    >
      {props.children}
      <If when={props.shown}>
        <FloatingSurface preset="capsule">
          <Button
            testID={props.testID}
            accessibilityLabel="回到最新消息"
            onPress={props.onPress}
            class="h-[34px] w-[34px] items-center justify-center rounded-full hover:bg-fill active:bg-fill-press"
          >
            <View style={{ transform: [{ rotate: "180deg" }] }}>
              <Icon name="arrow-up" size={16} tone="fg" />
            </View>
          </Button>
        </FloatingSurface>
      </If>
    </View>
  );
}
