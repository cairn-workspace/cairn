import { cleanup, colorScheme, effect, openUrl, signal, Text, token, View, WebView } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { type Drawing, diagramDocument, drawDiagram, fitDrawing } from "../lib/diagram";
import { projectColorValue } from "../lib/project-colors";
import type { MessageFile } from "../lib/message-attachments";
import {
  LIVE_PAGE_HEIGHT,
  livePageHeight,
  measuredPageHeight,
  OUTPUT_PREVIEW_BRIDGE,
  outputPreviewDocument,
  outputPreviewLinkFromMessage,
  PAGE_HEIGHT_BRIDGE,
} from "../lib/output-preview";
import { hostConfig, openAttachment, openDiagram, pageHeights, pageHtml, showToast } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Icon } from "../ui/icons";
import { Skeleton } from "../ui/loading";
import { ReplyFile } from "./MessageAttachments";

export function PageView(props: {
  testID: string;
  html: string;
  scrollable?: boolean;
  onHeight?: (height: number) => void;
  onLoad?: () => void;
}) {
  return (
    <View class="flex-1 bg-white">
      <WebView
        testID={props.testID}
        html={outputPreviewDocument(props.html)}
        allowNavigation={[]}
        incognito
        scrollable={props.scrollable}
        injectedJavaScriptBeforeContentLoaded={OUTPUT_PREVIEW_BRIDGE}
        injectedJavaScript={props.onHeight ? PAGE_HEIGHT_BRIDGE : undefined}
        onLoad={() => props.onLoad?.()}
        onMessage={(e) => {
          const height = measuredPageHeight(e.data);
          if (height !== null) return props.onHeight?.(height);
          const url = outputPreviewLinkFromMessage(e.data);
          if (url) void openUrl(url).catch(() => showToast(t("liveBlocks.openLinkFailed")));
        }}
        class="flex-1"
      />
    </View>
  );
}

function BlockBar(props: { title: string; openTestID: string; onOpen: () => void; copy?: () => string }) {
  return (
    <View class="h-9 flex-row items-center gap-1 pl-3.5 pr-1.5">
      <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.title}
      </Text>
      <If when={props.copy}>
        {(copy) => <CopyButton testID="diagram-copy" text={() => copy()()} label={t("liveBlocks.copySource")} copiedLabel={t("liveBlocks.copied")} revealOnHover />}
      </If>
      <Button
        testID={props.openTestID}
        accessibilityLabel={t("liveBlocks.openRight")}
        onPress={() => props.onOpen()}
        class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        <Icon name="maximize" size={16} tone="muted" />
      </Button>
    </View>
  );
}

const BLOCK = "group w-full overflow-hidden rounded-[14px] border-[0.5px] border-foreground/[0.12]";

export function LivePage(props: { part: MessageFile }) {
  const html = signal<string | null>(null);
  const failed = signal(false);
  const loaded = signal(false);
  const content = signal(pageHeights.of(props.part.attachmentId) ?? LIVE_PAGE_HEIGHT.initial);
  effect(() => {
    const host = hostConfig();
    const id = props.part.attachmentId;
    if (!host) return;
    let live = true;
    pageHtml(host, id).then((text) => live && html.set(text), () => live && failed.set(true));
    cleanup(() => {
      live = false;
    });
  });
  const height = () => livePageHeight(content());
  return (
    <View>
      <If when={failed()}>
        <ReplyFile part={props.part} />
      </If>
      <If when={!failed()}>
        <View testID={`live-page-${props.part.attachmentId}`} class={BLOCK} style={{ borderCurve: "continuous" }}>
          <BlockBar title={props.part.label} openTestID="live-page-open" onOpen={() => void openAttachment(props.part)} />
          <View class="border-t-[0.5px] border-foreground/[0.08]" style={{ height: height() }}>
            <If when={html()}>
              {(text) => (
                <View class="flex-1" style={{ opacity: loaded() ? 1 : 0 }}>
                  <PageView
                    testID="live-page-view"
                    html={text()}
                    scrollable={content() > LIVE_PAGE_HEIGHT.max}
                    onHeight={(measured) => {
                      void pageHeights.keep(props.part.attachmentId, measured);
                      content.set(measured);
                    }}
                    onLoad={() => loaded.set(true)}
                  />
                </View>
              )}
            </If>
            <If when={!loaded()}>
              <View testID="live-page-loading" class="gap-2.5 p-4" style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
                <Skeleton width={220} height={14} radius={5} />
                <Skeleton width={340} height={14} radius={5} />
                <Skeleton width={280} height={14} radius={5} />
              </View>
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

const DIAGRAM_SERIES = ["slate", "amber", "moss", "rose", "plum", "teal", "gray"] as const;

const diagramColors = () => ({
  background: token("background"),
  foreground: token("foreground"),
  muted: token("muted-foreground"),
  surface: token("card"),
  border: token("muted-foreground"),
  danger: token("destructive"),
  series: DIAGRAM_SERIES.map((name) => projectColorValue(name, colorScheme() === "dark")!),
});

const DIAGRAM_PADDING = 20;

export function DiagramBlock(props: { drawing: Drawing; source: string }) {
  const width = signal(0);
  const page = () => diagramDocument(props.drawing, diagramColors());
  const size = () => fitDrawing(props.drawing, width() - DIAGRAM_PADDING * 2);
  return (
    <View
      testID="diagram-block"
      class={BLOCK}
      style={{ borderCurve: "continuous" }}
      onLayout={(e) => width.set(e.bounds.size.width)}
    >
      <BlockBar title={t("liveBlocks.diagramTitle")} openTestID="diagram-open" onOpen={() => openDiagram(props.source, diagramDocument(props.drawing, diagramColors(), true))} copy={() => props.source} />
      <If when={width() > 0}>
        <View class="items-center px-5 pb-5 pt-1">
          <View style={size()}>
            <WebView testID="diagram-view" html={page()} allowNavigation={[]} incognito javaScriptEnabled={false} scrollable={false} class="flex-1" />
          </View>
        </View>
      </If>
    </View>
  );
}

export const DIAGRAM_ROOM = 640;

export const drawingOf = (source: string) => drawDiagram(source, DIAGRAM_ROOM);
