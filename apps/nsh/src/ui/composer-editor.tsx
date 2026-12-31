import { cleanup, signal } from "nsh";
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
import {
  composerDocText,
  composerTextDoc,
  composerTextEnd,
  transformPastedComposerSlice,
} from "../lib/composer-doc";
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
  setText: (text: string) => void;
  sync: () => void;
  onClear?: (listener: (programmatic: boolean) => void) => () => void;
}

export function createComposerEditor(
  onSubmit: () => void,
  onUserChange?: (text: string) => void,
  onQueue?: () => void,
  onRecallLast?: () => void,
): ComposerEditorSession {
  const text = signal("");
  const submit = new RichEditorPlugin("composer-submit").captureKeys(["Enter", "Mod-Enter"], (key) =>
    key === "Mod-Enter" ? (onQueue ?? onSubmit)() : onSubmit(),
  );
  submit.capturing = true;
  const recall = new RichEditorPlugin("composer-recall").captureKeys(["ArrowUp"], () => onRecallLast?.());
  recall.capturing = Boolean(onRecallLast);
  const pasteMarkdown = new RichEditorPlugin("composer-markdown-paste").transformPasted(transformPastedComposerSlice);
  const keys = defineExtension({
    name: "composerKeys",
    priority: 10_000,
    addKeyboardShortcuts: () => ({
      "Shift-Enter": first([splitListItem("listItem"), liftListItem("listItem"), { command: "splitBlock" }]),
    }),
    addProseMirrorPlugins: () => [
      suggestion({ key: "mention", char: "@", anyPrefix: true, captureKeys: LIST_KEYS }),
      suggestion({ key: "command", char: "/", startOfLine: true, captureKeys: LIST_KEYS }),
      pasteMarkdown,
      submit,
      recall,
    ],
  });
  const editor = createRichEditor({ extensions: [keys, LISTS_ONLY, mentionNode] });
  const clearListeners = new Set<(programmatic: boolean) => void>();
  let settingContent = false;
  let programmaticRevision = -1;
  const syncDoc = (programmatic = false) => {
    const next = composerDocText(editor.doc);
    text.set(next);
    recall.capturing = Boolean(onRecallLast) && next === "";
    if (next === "") {
      for (const listener of clearListeners) listener(programmatic);
    }
    return next;
  };
  return {
    editor,
    text,
    onClear: (listener) => {
      clearListeners.add(listener);
      return () => {
        clearListeners.delete(listener);
      };
    },
    sync: () => {
      const isProgrammatic = settingContent || editor.revision === programmaticRevision;
      const next = syncDoc(isProgrammatic);
      if (!isProgrammatic) onUserChange?.(next);
    },
    setText: (next) => {
      settingContent = true;
      try {
        const doc = composerTextDoc(next);
        editor.setContent(doc);
        editor.run(setTextSelection(composerTextEnd(doc)));
        programmaticRevision = editor.revision;
        syncDoc(true);
      } finally {
        settingContent = false;
      }
    },
  };
}

export function ComposerEditor(props: { testID: string; session: ComposerEditorSession; placeholder: string; autoFocus?: boolean; onFocusIn?: () => void; onFocusOut?: () => void; minHeight?: number; class?: string; onPasteFiles: (paste: RichEditorPastedFiles) => void }) {
  const contentHeight = signal(LINE_PX);
  const composing = signal(false);
  const resetHeight = (programmatic = false) => {
    if (programmatic) composing.set(false);
    if (programmatic || !composing()) contentHeight.set(LINE_PX);
  };
  const detachClear = props.session.onClear?.(resetHeight);
  cleanup(() => detachClear?.());
  return (
    <RichEditor
      testID={props.testID}
      editor={props.session.editor}
      placeholder={props.placeholder}
      autoFocus={props.autoFocus}
      onFocusIn={props.onFocusIn}
      onFocusOut={props.onFocusOut}
      accessibilityLabel={t("ui.composer.messageLabel")}
      onChange={() => {
        props.session.sync();
        if (props.session.text().length === 0) resetHeight();
      }}
      onCompositionChange={(e) => {
        composing.set(e.composing);
        if (!e.composing && props.session.text().length === 0) contentHeight.set(LINE_PX);
      }}
      onPasteFiles={(e) => props.onPasteFiles(e.paste)}
      onContentSizeChange={(e) => {
        if (!composing() && props.session.text().length === 0) {
          contentHeight.set(LINE_PX);
          return;
        }
        contentHeight.set(Math.ceil(e.contentSize.height));
      }}
      style={{
        height:
          !composing() && props.session.text().length === 0
            ? (props.minHeight ?? LINE_PX)
            : Math.min(MAX_TEXT_PX, Math.max(props.minHeight ?? LINE_PX, contentHeight())),
      }}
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
