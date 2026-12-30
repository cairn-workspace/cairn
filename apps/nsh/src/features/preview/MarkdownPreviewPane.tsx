import { signal, Text, View } from "nsh";
import type { TextViewStyles } from "nsh/base";
import { t } from "../../i18n";
import { isPhone } from "../../lib/phone";
import { CopyButton } from "../../ui/copy-button";
import { MarkdownBody } from "../../ui/markdown";
import { EmptyState } from "../../ui/search-field";
import { READING } from "../../ui/surface-tokens";
import { TopBarScroll } from "../../ui/top-bar";
import { MEASURE } from "../../ui/typography-tokens";

const NARROW_PANE_PX = 460;

const NARROW_MARKDOWN_STYLES: TextViewStyles = {
  tableCell: { fontSize: 12, lineHeight: 17, paddingHorizontal: 8, paddingVertical: 6 },
  tableHeaderCell: { fontSize: 12, lineHeight: 17, paddingHorizontal: 8, paddingVertical: 6, fontWeight: "600" },
  codeBlockCode: { fontSize: 12, lineHeight: 18 },
};

export function MarkdownPreviewPane(props: { title: string; markdown: string }) {
  const paneWidth = signal(0);
  const narrow = () => isPhone || (paneWidth() > 0 && paneWidth() < NARROW_PANE_PX);
  const empty = () => props.markdown.trim().length === 0;
  return (
    <View
      testID="markdown-preview-pane"
      class="flex-1"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) paneWidth.set(e.bounds.size.width);
      }}
    >
      <TopBarScroll surface="panel" contentClass={narrow() ? "grow px-4 py-4 gap-3" : "grow px-6 py-5 gap-4"}>
        <View class={`w-full self-center ${MEASURE.conversation} gap-3`}>
          <View class="flex-row items-center justify-between gap-2 border-b-[0.5px] border-border pb-2.5">
            <Text
              testID="markdown-preview-title"
              class="min-w-0 flex-1 text-[13px] font-medium text-muted-foreground"
              style={{ numberOfLines: 1 }}
            >
              {props.title}
            </Text>
            <CopyButton
              testID="markdown-preview-copy"
              label={t("rightPanel.copyMarkdown")}
              copiedLabel={t("rightPanel.copiedMarkdown")}
              text={() => props.markdown}
            />
          </View>
          <If when={empty()}>
            <EmptyState
              title={t("rightPanel.emptyMarkdownTitle")}
              detail={t("rightPanel.emptyMarkdownDetail")}
            />
          </If>
          <If when={!empty()}>
            <MarkdownBody
              testID="markdown-preview-body"
              markdown={props.markdown}
              compact={narrow()}
              styles={narrow() ? NARROW_MARKDOWN_STYLES : undefined}
              class={READING}
            />
          </If>
        </View>
      </TopBarScroll>
    </View>
  );
}
