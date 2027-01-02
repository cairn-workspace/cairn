import { token, type TextStyle } from "nsh";
import { TextView, type TextViewDocument, type TextViewProps, type TextViewStyles } from "nsh/base";
import { buildReplyMarkdownStyles, codeBlockActions } from "./reply-markdown-styles";
import { TEXT_SELECTION_CLASS, TRANSPARENT_TEXT_SELECTION_CLASS } from "./surface-tokens";

const COMPACT_STYLES: TextViewStyles = {
  heading1: { fontSize: 16, lineHeight: 22, marginTop: 10, marginBottom: 4 },
  heading2: { fontSize: 15, lineHeight: 20, marginTop: 8, marginBottom: 4 },
  heading3: { fontSize: 14, lineHeight: 20, marginTop: 6, marginBottom: 2 },
  heading4: { fontSize: 13, lineHeight: 18, marginTop: 6, marginBottom: 2 },
};

export type MarkdownBodyProps = {
  markdown?: string;
  document?: TextViewDocument;
  compact?: boolean;
  class?: string;
  style?: TextStyle;
  styles?: TextViewStyles;
} & Omit<TextViewProps, "markdown" | "document" | "class" | "style" | "styles">;

export function MarkdownBody(props: MarkdownBodyProps) {
  const mergedStyles = (): TextViewStyles =>
    buildReplyMarkdownStyles(token("border"), props.compact ? { ...COMPACT_STYLES, ...props.styles } : props.styles);
  const actions = () => props.codeBlockActions ?? codeBlockActions();
  const className = () => {
    const base = props.class ?? "";
    return base.includes(TEXT_SELECTION_CLASS) || base.includes(TRANSPARENT_TEXT_SELECTION_CLASS) ? base : `${base} ${TEXT_SELECTION_CLASS}`.trim();
  };
  const links = () => props.links ?? "open";
  const selectable = () => props.selectable ?? true;

  return (
    <If
      when={props.document !== undefined}
      else={
        <TextView
          ref={props.ref}
          testID={props.testID}
          markdown={props.markdown ?? ""}
          renderCustom={props.renderCustom}
          options={props.options}
          links={links()}
          selectable={selectable()}
          contextMenu={props.contextMenu}
          onContextMenuSelect={props.onContextMenuSelect}
          searchMatches={props.searchMatches}
          currentSearchMatch={props.currentSearchMatch}
          styles={mergedStyles()}
          codeBlockActions={actions()}
          class={className()}
          style={props.style}
        />
      }
    >
      <TextView
        ref={props.ref}
        testID={props.testID}
        document={props.document}
        renderCustom={props.renderCustom}
        options={props.options}
        links={links()}
        selectable={selectable()}
        contextMenu={props.contextMenu}
        onContextMenuSelect={props.onContextMenuSelect}
        searchMatches={props.searchMatches}
        currentSearchMatch={props.currentSearchMatch}
        styles={mergedStyles()}
        codeBlockActions={actions()}
        class={className()}
        style={props.style}
      />
    </If>
  );
}
