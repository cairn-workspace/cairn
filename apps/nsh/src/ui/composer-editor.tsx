import { signal } from "nsh";
import {
  createRichEditor,
  defineExtension,
  first,
  liftListItem,
  RichEditor,
  type RichEditorPastedFiles,
  RichEditorPlugin,
  type RichEditorSession,
  splitListItem,
  StarterKit,
} from "nsh/base";
import { composerDocText, composerTextDoc } from "../lib/composer-doc";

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

export interface ComposerEditorSession {
  editor: RichEditorSession;
  text: () => string;
  setText: (text: string) => void;
  sync: () => void;
}

export function createComposerEditor(
  onSubmit: () => void,
  onUserChange?: (text: string) => void,
): ComposerEditorSession {
  const text = signal("");
  const submit = new RichEditorPlugin("composer-submit").captureKeys(["Enter"], () => onSubmit());
  submit.capturing = true;
  const keys = defineExtension({
    name: "composerKeys",
    priority: 10_000,
    addKeyboardShortcuts: () => ({
      "Shift-Enter": first([splitListItem("listItem"), liftListItem("listItem"), { command: "splitBlock" }]),
    }),
    addProseMirrorPlugins: () => [submit],
  });
  const editor = createRichEditor({ extensions: [keys, LISTS_ONLY] });
  let settingContent = false;
  const syncDoc = () => {
    const next = composerDocText(editor.doc);
    text.set(next);
    return next;
  };
  return {
    editor,
    text,
    sync: () => {
      const next = syncDoc();
      if (!settingContent) onUserChange?.(next);
    },
    setText: (next) => {
      settingContent = true;
      try {
        editor.setContent(composerTextDoc(next));
        syncDoc();
      } finally {
        settingContent = false;
      }
    },
  };
}

export function ComposerEditor(props: { testID: string; session: ComposerEditorSession; placeholder: string; class?: string; onPasteFiles: (paste: RichEditorPastedFiles) => void }) {
  const contentHeight = signal(LINE_PX);
  return (
    <RichEditor
      testID={props.testID}
      editor={props.session.editor}
      placeholder={props.placeholder}
      accessibilityLabel="消息"
      onChange={props.session.sync}
      onPasteFiles={(e) => props.onPasteFiles(e.paste)}
      onContentSizeChange={(e) => contentHeight.set(Math.ceil(e.contentSize.height))}
      style={{ height: Math.min(MAX_TEXT_PX, Math.max(LINE_PX, contentHeight())) }}
      class={props.class}
      classes={{
        content: "p-0 text-[15px] leading-[22px] text-foreground",
        orderedMarker: "text-[15px] leading-[22px] text-muted-foreground",
        bulletMarker: "text-[15px] leading-[22px] text-muted-foreground",
        nodes: { paragraph: "my-0", orderedList: LIST_CLASS, bulletList: LIST_CLASS, listItem: "my-0" },
      }}
    />
  );
}
