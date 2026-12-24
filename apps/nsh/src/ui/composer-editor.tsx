import { effect, signal, Text, View, type ViewStyle } from "nsh";
import {
  createRichEditor,
  defineExtension,
  first,
  liftListItem,
  RichEditor,
  type RichEditorPastedFiles,
  RichEditorPlugin,
  type RichEditorSession,
  type RichNodeViewProps,
  splitListItem,
  StarterKit,
  suggestion,
} from "nsh/base";
import { composerDocText, composerTextDoc } from "../lib/composer-doc";
import type { MessageArrival } from "../api/types";
import type { Mention } from "../lib/mentions";
import { Icon } from "./icons";

export const EDITOR_LINE_PX = 22;
const MAX_TEXT_PX = 220;
const LIST_CLASS = "my-0 mb-2 gap-1 pl-7 last:mb-0";

const LISTS_ONLY = StarterKit.configure({
  blockquote: false,
  bold: false,
  code: false,
  codeBlock: false,
  hardBreak: false,
  heading: false,
  highlight: false,
  horizontalRule: false,
  image: false,
  italic: false,
  link: false,
  strike: false,
  taskItem: false,
  taskList: false,
  textAlign: false,
  textStyle: false,
  trailingNode: false,
  typography: false,
  underline: false,
});

export const SUGGESTION_KEYS = ["mention", "command"] as const;
export type SuggestionKey = (typeof SUGGESTION_KEYS)[number];

const ARRIVAL_KEYS: Record<string, MessageArrival> = { Enter: "interrupt", "Mod-Enter": "queue" };
const LIST_KEYS = ["ArrowUp", "ArrowDown", "Enter", "Tab"];
export const MENTION_ICONS: Record<Mention["kind"], string> = { project: "folder", skill: "layers", machine: "monitor", agent: "sparkles" };

type MentionIcon = (mention: Mention) => string;

function MentionChip(props: { view: RichNodeViewProps; icon: MentionIcon }) {
  return (
    <View
      testID="composer-mention"
      style={{ borderCurve: "continuous" }}
      class={`h-[20px] flex-row items-center gap-1 rounded-small px-1.5 ${props.view.selected ? "bg-fill-deep" : "bg-fill-strong"}`}
    >
      <Icon name={props.icon(props.view.node.attrs as Mention)} size={12} tone="fg" />
      <Text class="text-body leading-[18px] text-foreground">{props.view.node.attrs.label}</Text>
    </View>
  );
}

const mentionNode = (icon: MentionIcon) => defineExtension({
  name: "mention",
  node: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: { kind: { default: "skill" }, id: { default: "" }, label: { default: "" } },
  },
  addNodeView: () => (view) => <MentionChip view={view} icon={icon} />,
});

export interface ComposerEditorSession {
  editor: RichEditorSession;
  text: () => string;
  setText: (text: string) => void;
  sync: () => void;
  recallFrom: (sent: () => readonly string[]) => void;
}

export function createComposerEditor(input: {
  onSubmit: (arrival: MessageArrival) => void;
  onUserChange: (text: string) => void;
  mentionIcon: MentionIcon;
}): ComposerEditorSession {
  const text = signal("");
  const submit = new RichEditorPlugin("composer-submit").captureKeys(Object.keys(ARRIVAL_KEYS), (key) => input.onSubmit(ARRIVAL_KEYS[key]!));
  submit.capturing = true;
  let sent: () => readonly string[] = () => [];
  const recalled = signal<{ back: number; words: string } | null>(null);
  const recall = new RichEditorPlugin("composer-recall").captureKeys(["ArrowUp", "ArrowDown"], (key) => {
    const said = sent();
    const back = Math.min((recalled()?.back ?? -1) + (key === "ArrowUp" ? 1 : -1), said.length - 1);
    const words = back < 0 ? "" : said[said.length - 1 - back]!;
    setText(words);
    recalled.set(back < 0 ? null : { back, words: text() });
    input.onUserChange(text());
  });
  const keys = defineExtension({
    name: "composerKeys",
    priority: 10_000,
    addKeyboardShortcuts: () => ({
      "Shift-Enter": first([splitListItem("listItem"), liftListItem("listItem"), { command: "splitBlock" }]),
    }),
    addProseMirrorPlugins: () => [
      suggestion({ key: "mention", char: "@", anyPrefix: true, captureKeys: LIST_KEYS }),
      suggestion({ key: "command", char: "/", startOfLine: true, captureKeys: LIST_KEYS }),
      recall,
      submit,
    ],
  });
  const editor = createRichEditor({ extensions: [keys, LISTS_ONLY, mentionNode(input.mentionIcon)] });
  let settingContent = false;
  const syncDoc = () => {
    const next = composerDocText(editor.doc);
    text.set(next);
    return next;
  };
  const setText = (next: string) => {
    settingContent = true;
    try {
      editor.setContent(composerTextDoc(next));
      syncDoc();
    } finally {
      settingContent = false;
    }
  };
  return {
    editor,
    text,
    recallFrom: (from) => {
      sent = from;
      effect(() => {
        const words = text();
        recall.capturing = from().length > 0 && (words === "" || words === recalled()?.words);
      });
    },
    sync: () => {
      const next = syncDoc();
      if (!settingContent) input.onUserChange(next);
    },
    setText: (next) => {
      recalled.set(null);
      setText(next);
    },
  };
}

export function ComposerEditor(props: { testID: string; session: ComposerEditorSession; placeholder: string; autoFocus?: boolean; class?: string; style?: ViewStyle; onPasteFiles: (paste: RichEditorPastedFiles) => void; onHeight: (height: number) => void; onFocused: (on: boolean) => void }) {
  const contentHeight = signal(EDITOR_LINE_PX);
  return (
    <RichEditor
      testID={props.testID}
      editor={props.session.editor}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      accessibilityLabel="消息"
      onChange={props.session.sync}
      onPasteFiles={(e) => props.onPasteFiles(e.paste)}
      onContentSizeChange={(e) => {
        const height = Math.ceil(e.contentSize.height);
        contentHeight.set(height);
        props.onHeight(height);
      }}
      onFocus={() => props.onFocused(true)}
      onBlur={() => props.onFocused(false)}
      style={{ ...props.style, height: Math.min(MAX_TEXT_PX, Math.max(EDITOR_LINE_PX, contentHeight())) }}
      class={props.class}
      classes={{
        content: "p-0 text-read leading-[22px] text-foreground",
        placeholder: "text-muted-foreground/70",
        orderedMarker: "text-read leading-[22px] text-muted-foreground",
        bulletMarker: "text-read leading-[22px] text-muted-foreground",
        nodes: { paragraph: "my-0", orderedList: LIST_CLASS, bulletList: LIST_CLASS, listItem: "my-0" },
      }}
      styles={{ orderedMarker: { fontVariant: ["tabular-nums"] } }}
    />
  );
}
