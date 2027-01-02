import type { MarkerRun } from "../../ui/marker-text";
import { cleanup, computed, effect, type JSX, keymap, signal, Text, type TextStyle, token, untracked, View, type ViewRef } from "nsh";
import { Button, Input, TextView, type TextViewBlock, type TextViewCustomNode, type TextViewDocument, type TextViewInline, type TextViewProps, type TextViewRef } from "nsh/base";
import type { CairnTodo } from "../../api/types";
import { t } from "../../i18n";
import { type FindBlock, hitsIn, stepHit } from "../../lib/conversation-find";
import { type HeldText, heldRangeOf, markSelectedDocument, registerHeldText } from "../../lib/held-selection";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { type Mention, mentionPieces, parseMentionLink } from "../../lib/mentions";
import type { QuestionAttachment } from "../../lib/pending-question";
import { isPhone } from "../../lib/phone";
import { type InlineUiBundle, stillScope } from "../../lib/reply-ui/element";
import type { Scope } from "../../lib/reply-ui/evaluate";
import { extractInlineUiTags, parseInlineUiLink } from "../../lib/reply-ui/inline";
import type { UiElement } from "../../lib/reply-ui/parse";
import type { ThreadReportItem } from "../../lib/reported-tasks";
import { Icon } from "../../ui/icons";
import { SentMention } from "../../ui/mention-chip";
import { FloatingSurface } from "../../ui/floating-primitives";
import { GlassFill } from "../../ui/glass-fill";
import { FILL, SURFACE_PRESETS, surfaceShellClass, TEXT_SELECTION_CLASS, TRANSPARENT_TEXT_SELECTION_CLASS, textSelectionStyle } from "../../ui/surface-tokens";
import { MarkdownBody } from "../../ui/markdown";
import { INLINE_CODE_TEXT } from "../../ui/reply-markdown-styles";
import { InlineUiPart } from "./InlineReplyUi";

import { barHeight } from "../../lib/phone";

const open = signal(false);
const query = signal("");
const index = signal(0);
const blocksOf = signal<() => FindBlock[]>(() => []);
const searched = signal(false);
const matchStyles = (selected: boolean) => ({
  highlight: { backgroundColor: token("marker") },
  searchMatch: { backgroundColor: token(selected ? "selection" : "search-match") },
  currentSearchMatch: { backgroundColor: token("search-match-current") },
  ...(selected ? { textStyle: INLINE_CODE_TEXT } : {}),
});
const BAR_PX = 36;
const BAR_GAP_PX = 8;
const views = new Map<string, TextViewRef>();
let field: { focus(): void; selectAll(): void } | undefined;

const hits = computed(() => (open() ? hitsIn(blocksOf()(), query()) : []));
const current = () => hits()[Math.min(index(), hits().length - 1)] ?? null;

export const findBarRoom = () => (searched() ? BAR_PX + BAR_GAP_PX : 0);

export const isFindOpen = () => open();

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

const MENTION = "mention";
const INLINE_UI = "inline-ui";
const QUESTION_OVERFLOW = "question-overflow";
const CELL_PADDING_PX = 24;
type PlacedMention = Mention & { columns?: number; testID?: string; maxWidth?: number; highlighted?: boolean };

export interface TrailingQuestionAttachments {
  items: readonly QuestionAttachment[];
  overflow?: number;
  onExpandOverflow?: () => void;
}

function inlinePlainText(inlines: readonly TextViewInline[]): string {
  return inlines
    .map((inline) => {
      switch (inline.type) {
        case "text":
        case "keyboard":
          return inline.text;
        case "code":
          return inline.code;
        case "math":
          return inline.tex;
        case "break":
          return "\n";
        case "strong":
        case "emphasis":
        case "strikethrough":
        case "underline":
        case "superscript":
        case "subscript":
        case "small":
        case "highlight":
        case "textStyle":
        case "link":
          return inlinePlainText(inline.content);
        case "custom":
          return inline.text ?? (inline.content ? inlinePlainText(inline.content) : "");
        default:
          return "";
      }
    })
    .join("");
}

type InlineUiLookup = { scheme: string; nodes: readonly UiElement[] };

const mapInlines = (content: TextViewInline[], columns = 1, inlineUi?: InlineUiLookup) =>
  content.map((inline) => mapInline(inline, columns, inlineUi));

function mapInline(inline: TextViewInline, columns: number, inlineUi?: InlineUiLookup): TextViewInline {
  switch (inline.type) {
    case "link": {
      if (inlineUi) {
        const uiNode = parseInlineUiLink(inline.url, inlineUi.scheme, inlineUi.nodes);
        if (uiNode) {
          return {
            type: "custom",
            name: INLINE_UI,
            text: inlinePlainText(inline.content),
            data: uiNode,
          };
        }
      }
      const mention = parseMentionLink(inline.url, inlinePlainText(inline.content));
      if (mention) {
        return { type: "custom", name: MENTION, text: mention.kind === "attachment" ? mention.label : `@${mention.label}`, data: { ...mention, columns } satisfies PlacedMention };
      }
      return inline;
    }
    case "strong":
    case "emphasis":
    case "strikethrough":
    case "underline":
    case "superscript":
    case "subscript":
    case "small":
      return { ...inline, content: mapInlines(inline.content, columns, inlineUi) };
    case "highlight":
    case "textStyle":
      return { ...inline, content: mapInlines(inline.content, columns, inlineUi) };
    default:
      return inline;
  }
}

function mapBlock(block: TextViewBlock, inlineUi?: InlineUiLookup): TextViewBlock {
  switch (block.type) {
    case "paragraph":
    case "heading":
      return { ...block, content: mapInlines(block.content, 1, inlineUi) };
    case "blockquote":
      return { ...block, children: block.children.map((child) => mapBlock(child, inlineUi)) };
    case "list":
      return {
        ...block,
        items: block.items.map((item) => ({ ...item, children: item.children.map((child) => mapBlock(child, inlineUi)) })),
      };
    case "details":
      return {
        ...block,
        summary: mapInlines(block.summary, 1, inlineUi),
        children: block.children.map((child) => mapBlock(child, inlineUi)),
      };
    case "table":
      return {
        ...block,
        head: block.head.map((cell) => ({ ...cell, content: mapInlines(cell.content, block.head.length, inlineUi) })),
        rows: block.rows?.map((row) => row.map((cell) => ({ ...cell, content: mapInlines(cell.content, block.head.length, inlineUi) }))),
      };
    default:
      return block;
  }
}

export function markdownDocumentOf(
  markdown: string,
  options?: TextViewProps["options"],
  preExtractedInlineUi?: InlineUiBundle,
  scope?: Scope | null,
): TextViewDocument {
  const opts = options ?? REPLY_MARKDOWN;
  const extracted = preExtractedInlineUi
    ? { markdown, nodes: preExtractedInlineUi.nodes, scheme: preExtractedInlineUi.scheme }
    : extractInlineUiTags(markdown, { streaming: "streaming" in opts ? Boolean(opts.streaming) : false, scope });
  const parsed = TextView.parse(extracted.markdown, opts);
  const inlineUi = extracted.nodes.length > 0 ? { scheme: extracted.scheme, nodes: extracted.nodes } : undefined;
  return {
    blocks: parsed.blocks.map((block) => mapBlock(block, inlineUi)),
    ...(parsed.footnotes
      ? {
          footnotes: parsed.footnotes.map((footnote) => ({
            ...footnote,
            children: footnote.children.map((child) => mapBlock(child, inlineUi)),
          })),
        }
      : {}),
  };
}

export function markdownText(markdown: string): string {
  return TextView.plainText(markdownDocumentOf(markdown, REPLY_MARKDOWN));
}

export const foundIn = (key: string): boolean => hits().some((hit) => hit.key === key);

export function markerRuns(markdown: string): MarkerRun[] | null {
  const { blocks } = TextView.parse(markdown, REPLY_MARKDOWN);
  const only = blocks[0];
  if (blocks.length !== 1 || only?.type !== "paragraph") return null;
  const runs: MarkerRun[] = [];
  const read = (content: TextViewInline[], look: Omit<MarkerRun, "text">): boolean =>
    content.every((inline) => {
      switch (inline.type) {
        case "text":
          runs.push({ ...look, text: inline.text });
          return true;
        case "break":
          runs.push({ ...look, text: "\n" });
          return true;
        case "code":
          runs.push({ ...look, code: true, text: inline.code });
          return true;
        case "strong":
          return read(inline.content, { ...look, bold: true });
        case "emphasis":
          return read(inline.content, { ...look, italic: true });
        case "highlight":
          return read(inline.content, { ...look, marked: true });
        default:
          return false;
      }
    });
  return read(only.content, { marked: false }) && runs.some((run) => run.marked) ? runs : null;
}

function documentOf(text: string, trailing?: TrailingQuestionAttachments): TextViewDocument {
  const content: TextViewInline[] = text.split("\n").flatMap((line, i) => [
    ...(i > 0 ? [{ type: "break" as const }] : []),
    ...mentionPieces(line).map((piece) =>
      "text" in piece
        ? { type: "text" as const, text: piece.text }
        : { type: "custom" as const, name: MENTION, text: piece.mention.kind === "attachment" ? piece.mention.label : `@${piece.mention.label}`, data: piece.mention },
    ),
  ]);
  if (trailing && trailing.items.length > 0) {
    const maxWidth = isPhone ? 280 : 320;
    for (const att of trailing.items) {
      content.push({ type: "text", text: " " });
      content.push({
        type: "custom",
        name: MENTION,
        text: att.label,
        data: {
          kind: "attachment",
          id: att.attachmentId,
          label: att.label,
          testID: `question-attachment-${att.attachmentId}`,
          maxWidth,
        } satisfies PlacedMention,
      });
    }
    if ((trailing.overflow ?? 0) > 0) {
      content.push({ type: "text", text: " " });
      content.push({
        type: "custom",
        name: QUESTION_OVERFLOW,
        text: `+${trailing.overflow}`,
        data: { overflow: trailing.overflow },
      });
    }
  }
  return { blocks: [{ type: "paragraph", content }] };
}

const customNode = (
  node: TextViewCustomNode,
  width: () => number,
  reports: () => ReadonlyMap<string, ThreadReportItem> | undefined,
  todos: () => readonly CairnTodo[] | undefined,
  attachments: () => readonly QuestionAttachment[] | undefined,
  trailing: () => TrailingQuestionAttachments | undefined,
  scope?: Scope | null,
  streaming?: boolean,
  onReachUi?: () => void,
) => {
  if (node.name === INLINE_UI) {
    return (
      <InlineUiPart
        node={node.data as UiElement}
        scope={scope ?? stillScope([])}
        streaming={streaming}
        onReach={onReachUi}
      />
    );
  }
  if (node.name === QUESTION_OVERFLOW) {
    const overflow = (node.data as { overflow?: number } | undefined)?.overflow ?? 0;
    return (
      <Button
        testID="question-attachments-more"
        onPress={() => trailing()?.onExpandOverflow?.()}
        style={{ borderCurve: "continuous", cursor: "default" }}
        class={`${isPhone ? "min-h-[34px] px-2.5" : "h-[20px] px-1.5"} items-center justify-center rounded-[5px] bg-foreground/[0.08] ${FILL.idle}`}
      >
        <Text class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {`+${overflow}`}
        </Text>
      </Button>
    );
  }
  if (node.name !== MENTION) return null;
  const mention = node.data as PlacedMention;
  const columns = mention.columns ?? 1;
  const cellRoom = () => (width() > 0 ? Math.floor(width() / columns) - (columns > 1 ? CELL_PADDING_PX : 0) : undefined);
  const room = () => {
    const base = cellRoom();
    if (mention.maxWidth !== undefined) return base !== undefined ? Math.min(base, mention.maxWidth) : mention.maxWidth;
    return base;
  };
  return (
    <SentMention
      testID={mention.testID}
      maxWidth={room()}
      mention={mention}
      highlighted={mention.highlighted}
      report={mention.kind === "todo" ? reports()?.get(mention.id) : undefined}
      todos={todos()}
      attachments={attachments()}
    />
  );
};

export function plainFindText(text: string): string {
  return TextView.plainText(documentOf(text));
}

export function FindableText(
  props: {
    findKey?: string;
    markdown?: string;
    plain?: string;
    reports?: ReadonlyMap<string, ThreadReportItem>;
    todos?: readonly CairnTodo[];
    attachments?: readonly QuestionAttachment[];
    trailingAttachments?: TrailingQuestionAttachments;
    scope?: Scope | null;
    streaming?: boolean;
    onReachUi?: () => void;
    class: string;
  } & Omit<TextViewProps, "markdown" | "document" | "class">,
) {
  const own = () => hits().filter((hit) => hit.key === props.findKey);
  const quote = TranscriptQuoteContext();
  let root: ViewRef | undefined;
  const text: HeldText = {
    plain: () => {
      const content = untracked(doc);
      return content ? TextView.plainText(content) : "";
    },
    view: () => root,
  };
  const selected = () => heldRangeOf(text);
  // The plain text stays replaced after a selection: a swap as the next drag begins would end that drag.
  const wasSelected = signal(false);
  effect(() => {
    if (selected()) wasSelected.set(true);
  });
  cleanup(registerHeldText(text));
  const hasTrailing = () => Boolean(props.trailingAttachments && props.trailingAttachments.items.length > 0);
  const simple = () =>
    !quote &&
    props.plain !== undefined &&
    !hasTrailing() &&
    own().length === 0 &&
    !selected() &&
    !wasSelected() &&
    mentionPieces(props.plain).every((piece) => "text" in piece);
  const doc = () =>
    props.plain !== undefined
      ? documentOf(props.plain, props.trailingAttachments)
      : props.markdown !== undefined
        ? markdownDocumentOf(props.markdown, props.options, undefined, props.scope)
        : undefined;
  const renderedDoc = () => {
    const content = doc();
    const range = selected();
    if (!content || !range) return content;
    return markSelectedDocument(content, TextView.plainText(content), range, MENTION);
  };
  const bodyClass = () =>
    quote ? `${props.class.replaceAll(TEXT_SELECTION_CLASS, "").trim()} ${TRANSPARENT_TEXT_SELECTION_CLASS}`.trim() : props.class;
  const bodyStyle = (): TextStyle | undefined => {
    const base =
      props.style && typeof props.style === "object" && !Array.isArray(props.style)
        ? (props.style as TextStyle)
        : undefined;
    if (!quote) return base;
    return base ? { ...base, selectionColor: "rgba(0, 0, 0, 0)" } : { selectionColor: "rgba(0, 0, 0, 0)" };
  };
  const at = () => {
    const hit = current();
    return hit?.key === props.findKey ? own().indexOf(hit) : null;
  };
  cleanup(() => {
    if (props.findKey) views.delete(props.findKey);
  });
  const width = signal(0);
  return (
    <View
      ref={(el) => {
        root = el;
      }}
      onLayout={(e) => width.set(e.bounds.size.width)}
    >
      <If when={simple()}>
        <Text class={`${props.class} ${TEXT_SELECTION_CLASS}`} style={textSelectionStyle()}>{props.plain}</Text>
      </If>
      <If when={!simple()}>
        <MarkdownBody
          ref={(view) => {
            if (props.findKey) views.set(props.findKey, view);
          }}
          document={renderedDoc()}
          renderCustom={(node) =>
            customNode(
              node,
              width,
              () => props.reports,
              () => props.todos,
              () => props.attachments,
              () => props.trailingAttachments,
              props.scope,
              props.streaming,
              props.onReachUi,
            )
          }
          options={props.options}
          links={props.links}
          selectable={props.selectable}
          contextMenu={props.contextMenu}
          onContextMenuSelect={props.onContextMenuSelect}
          searchMatches={selected() ? [selected()!] : own()}
          currentSearchMatch={selected() ? null : at()}
          styles={matchStyles(selected() !== null)}
          class={bodyClass()}
          style={bodyStyle()}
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
      class={`h-6 w-6 items-center justify-center rounded-full ${props.disabled ? "opacity-40" : `${FILL.idle} active:bg-foreground/[0.14]`}`}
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
    return hits().length === 0 ? t("find.noResults") : `${Math.min(index(), hits().length - 1) + 1}/${hits().length}`;
  };
  return (
    <View
      testID="find-bar"
      role="search"
      style={{ ...SURFACE_PRESETS.capsule, position: "absolute", top: barHeight() + BAR_GAP_PX, height: BAR_PX, right: 12, zIndex: 2 }}
      class={`w-[280px] flex-row items-center gap-2 pl-3.5 pr-1.5 ${surfaceShellClass("capsule")}`}
    >
      <GlassFill corner={999} />
      <Input
        testID="find-input"
        ref={(ref) => {
          field = ref;
        }}
        autoFocus
        value={query()}
        placeholder={t("find.placeholder")}
        accessibilityLabel={t("find.placeholder")}
        onChange={(e) => search(e.value)}
        onSubmit={() => stepFind(1)}
        submitBehavior="submit"
        class={`h-6 min-w-0 flex-1 text-[13px] text-foreground ${TEXT_SELECTION_CLASS}`}
      />
      <Text testID="find-count" class="shrink-0 font-mono text-[12px] text-muted-foreground tabular-nums">{count()}</Text>
      <View class="shrink-0 flex-row items-center">
        <FindButton testID="find-previous" label={t("find.previous")} icon="chevron-up" disabled={hits().length === 0} onPress={() => stepFind(-1)} />
        <FindButton testID="find-next" label={t("find.next")} icon="chevron-down" disabled={hits().length === 0} onPress={() => stepFind(1)} />
        <View class="mx-1 h-3.5 w-px bg-hairline" />
        <FindButton testID="find-close" label={t("find.close")} icon="close" onPress={close} />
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

export function LatestButton(props: { shown: boolean; bottom: number; onPress: () => void; children?: JSX.Element }) {
  return (
    <View
      style={{ position: "absolute", left: 0, right: 0, bottom: props.bottom, pointerEvents: "box-none" }}
      class="flex-row items-center justify-center gap-2"
    >
      {props.children}
      <If when={props.shown}>
        <FloatingSurface preset="capsule">
          <Button
            testID="scroll-to-latest"
            accessibilityLabel={t("find.jumpLatest")}
            onPress={props.onPress}
            class="h-[34px] w-[34px] items-center justify-center rounded-full hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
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
