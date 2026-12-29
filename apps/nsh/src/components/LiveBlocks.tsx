import { colorScheme, openUrl, signal, Text, token, View, WebView, type WebViewRef } from "nsh";
import { ANNOTATE_LAYER } from "../lib/annotate-page";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { type Drawing, diagramDocument, drawDiagram, fitDrawing } from "../lib/diagram";
import { projectColorValue } from "../lib/project-colors";
import {
  measuredPageHeight,
  OUTPUT_PREVIEW_BRIDGE,
  outputPreviewDocument,
  outputPreviewLinkFromMessage,
  PAGE_HEIGHT_BRIDGE,
  stagePointerDownFromMessage,
  stageScrollFromMessage,
} from "../lib/output-preview";
import { notifyStageCanvasPress, notifyStageScroll } from "../lib/stage-portal";
import { APP_LINK_BRIDGE } from "../lib/task-app";
import { widgetDocument } from "../lib/widget";
import { openDiagram, openWidget, showToast, widgetHeights } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Icon } from "../ui/icons";
import { Skeleton } from "../ui/loading";

export function PageView(props: {
  testID: string;
  html?: string;
  url?: string;
  scrollable?: boolean;
  onHeight?: (height: number) => void;
  onLoad?: () => void;
  bare?: boolean;
  annotatable?: boolean;
  pageRef?: (page: WebViewRef) => void;
  onAnnotate?: (data: string) => void;
}) {
  return (
    <View class={`flex-1 ${props.bare ? "" : "bg-white"}`}>
      <WebView
        testID={props.testID}
        {...(props.url !== undefined ? { src: props.url, allowNavigation: ["localhost"] } : { html: outputPreviewDocument(props.html ?? ""), allowNavigation: [] })}
        incognito
        scrollable={props.scrollable}
        injectedJavaScriptBeforeContentLoaded={props.url !== undefined ? OUTPUT_PREVIEW_BRIDGE + APP_LINK_BRIDGE : OUTPUT_PREVIEW_BRIDGE}
        injectedJavaScript={props.annotatable ? ANNOTATE_LAYER : props.onHeight ? PAGE_HEIGHT_BRIDGE : undefined}
        ref={(page: WebViewRef) => props.pageRef?.(page)}
        onLoad={() => props.onLoad?.()}
        onMessage={(e) => {
          const height = measuredPageHeight(e.data);
          if (height !== null) return props.onHeight?.(height);
          const scroll = stageScrollFromMessage(e.data);
          if (scroll !== null) return notifyStageScroll(scroll);
          if (stagePointerDownFromMessage(e.data)) return notifyStageCanvasPress();
          const url = outputPreviewLinkFromMessage(e.data);
          if (!url) return props.onAnnotate?.(e.data);
          void openUrl(url).catch(() => showToast(t("liveBlocks.openLinkFailed")));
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

const widgetColors = () => ({
  ground: token("background"),
  foreground: token("foreground"),
  muted: token("muted-foreground"),
  tile: token("card"),
  line: token("border"),
  accent: token("primary"),
  accentForeground: token("primary-foreground"),
  series: DIAGRAM_SERIES.map((name) => projectColorValue(name, colorScheme() === "dark")!),
});

const WIDGET_HEIGHT = { initial: 240, max: 1600 };

export function WidgetBlock(props: { widget: { title: string; html: string; closed: boolean }; streaming: boolean }) {
  const measured = signal<number | null>(widgetHeights.of(props.widget.html) ?? null);
  const loaded = signal(false);
  const page = (opened = false) => widgetDocument(props.widget.html, widgetColors(), colorScheme() === "dark", opened);
  const height = () => Math.min(measured() ?? WIDGET_HEIGHT.initial, WIDGET_HEIGHT.max);
  return (
    <If when={props.widget.closed || !props.streaming}>
      <View testID="widget-block" accessibilityLabel={props.widget.title || undefined} class="group w-full">
        <View style={{ height: height(), opacity: loaded() && measured() !== null ? 1 : 0 }}>
          <PageView
            testID="widget-view"
            bare
            html={page()}
            scrollable={(measured() ?? 0) > WIDGET_HEIGHT.max}
            onHeight={(next) => {
              void widgetHeights.keep(props.widget.html, next);
              measured.set(next);
            }}
            onLoad={() => loaded.set(true)}
          />
        </View>
        <If when={!loaded()}>
          <View testID="widget-loading" class="gap-2.5 py-1" style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
            <Skeleton width={220} height={14} radius={5} />
            <Skeleton width={340} height={14} radius={5} />
          </View>
        </If>
        <View class="mt-1 h-6 flex-row items-center gap-1 opacity-0 group-hover:opacity-100 focus-within:opacity-100">
          <CopyButton testID="widget-copy" text={() => props.widget.html} label={t("liveBlocks.copyWidget")} copiedLabel={t("liveBlocks.copied")} />
          <Button
            testID="widget-open"
            accessibilityLabel={t("liveBlocks.openRight")}
            onPress={() => openWidget(props.widget.title, page(true))}
            class="h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
          >
            <Icon name="maximize" size={16} tone="muted" />
          </Button>
        </View>
      </View>
    </If>
  );
}

export const DIAGRAM_ROOM = 640;

export const drawingOf = (source: string) => drawDiagram(source, DIAGRAM_ROOM);
