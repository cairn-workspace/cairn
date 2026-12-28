import { signal } from "nsh";
import { t } from "../i18n";
import {
  createRichEditor,
  defineExtension,
  first,
  liftListItem,
  RichEditor,
  type RichEditorPastedFiles,
  RichEditorPlugin,
  type RichEditorSession,
  setTextSelection,
  splitListItem,
  StarterKit,
  suggestion,
} from "nsh/base";
import { composerDocText, composerTextDoc, composerTextEnd } from "../lib/composer-doc";
import type { Mention } from "../lib/mentions";
import { MentionChip } from "./mention-chip";

const LINE_PX = 22;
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

const LIST_KEYS = ["ArrowUp", "ArrowDown", "Enter", "Tab"];

const mentionNode = defineExtension({
  name: "mention",
  node: {
    group: "inline",
    inline: true,
    atom: true,
    selectable: false,
    attrs: { kind: { default: "skill" }, id: { default: "" }, label: { default: "" } },
  },
  addNodeView: () => (view) => <MentionChip testID="composer-mention" mention={view.node.attrs as unknown as Mention} selected={view.selected} />,
});

export interface ComposerEditorSession {
  editor: RichEditorSession;
  text: () => string;
  focused: () => boolean;
  setFocused: (next: boolean) => void;
  setText: (text: string) => void;
  sync: () => void;
}

export function createComposerEditor(
  onSubmit: () => void,
  onUserChange?: (text: string) => void,
  onQueue?: () => void,
  onRecallLast?: () => void,
): ComposerEditorSession {
  const text = signal("");
  const focused = signal(false);
  const submit = new RichEditorPlugin("composer-submit").captureKeys(["Enter", "Mod-Enter"], (key) =>
    key === "Mod-Enter" ? (onQueue ?? onSubmit)() : onSubmit(),
  );
  submit.capturing = true;
  const recall = new RichEditorPlugin("composer-recall").captureKeys(["ArrowUp"], () => onRecallLast?.());
  recall.capturing = Boolean(onRecallLast);
  const keys = defineExtension({
    name: "composerKeys",
    priority: 10_000,
    addKeyboardShortcuts: () => ({
      "Shift-Enter": first([splitListItem("listItem"), liftListItem("listItem"), { command: "splitBlock" }]),
    }),
    addProseMirrorPlugins: () => [
      suggestion({ key: "mention", char: "@", anyPrefix: true, captureKeys: LIST_KEYS }),
      suggestion({ key: "command", char: "/", startOfLine: true, captureKeys: LIST_KEYS }),
      submit,
      recall,
    ],
  });
  const editor = createRichEditor({ extensions: [keys, LISTS_ONLY, mentionNode] });
  let settingContent = false;
  const syncDoc = () => {
    const next = composerDocText(editor.doc);
    text.set(next);
    recall.capturing = Boolean(onRecallLast) && next === "";
    return next;
  };
  return {
    editor,
    text,
    focused,
    setFocused: (next) => focused.set(next),
    sync: () => {
      const next = syncDoc();
      if (!settingContent) onUserChange?.(next);
    },
    setText: (next) => {
      settingContent = true;
      try {
        const doc = composerTextDoc(next);
        editor.setContent(doc);
        editor.run(setTextSelection(composerTextEnd(doc)));
        syncDoc();
      } finally {
        settingContent = false;
      }
    },
  };
}

export function ComposerEditor(props: { testID: string; session: ComposerEditorSession; placeholder: string; autoFocus?: boolean; minHeight?: number; class?: string; onPasteFiles: (paste: RichEditorPastedFiles) => void }) {
  const contentHeight = signal(LINE_PX);
  return (
    <RichEditor
      testID={props.testID}
      editor={props.session.editor}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      accessibilityLabel={t("ui.composer.messageLabel")}
      onChange={props.session.sync}
      onFocus={() => props.session.setFocused(true)}
      onBlur={() => props.session.setFocused(false)}
      onPasteFiles={(e) => props.onPasteFiles(e.paste)}
      onContentSizeChange={(e) => contentHeight.set(Math.ceil(e.contentSize.height))}
      style={{ height: Math.min(MAX_TEXT_PX, Math.max(props.minHeight ?? LINE_PX, contentHeight())) }}
      class={props.class}
      classes={{
        content: "p-0 text-[14px] leading-[22px] text-foreground",
        placeholder: "text-muted-foreground/70",
        orderedMarker: "font-mono text-[14px] leading-[22px] text-muted-foreground",
        bulletMarker: "text-[14px] leading-[22px] text-muted-foreground",
        nodes: { paragraph: "my-0", orderedList: LIST_CLASS, bulletList: LIST_CLASS, listItem: "my-0" },
      }}
    />
  );
}
