import { barTop, isPhone } from "../../lib/phone";
import { cleanup, Clipboard, computed, createMotion, Easing, effect, Image, keymap, linkedSignal, reduceMotion, type ScrollRef, signal, Text, untracked, Video, View, type ViewRef, WebView } from "nsh";
import { Button } from "nsh/base";
import { attachmentSource } from "../../api/cairn-client";
import { prefetchAttachmentSource } from "../../api/projects-and-conversations";
import { evalReadOnly } from "../../lib/eval-readonly";
import type { PendingAttachment } from "../../api/types"; import { t } from "../../i18n";
import type { OutboxItemStatus } from "../../lib/offline-outbox";
import { formatMessageTime } from "../../lib/format";
import { fitImage } from "../../lib/image-layout";
import { notifyTranscriptMediaLoaded } from "../../lib/transcript-follow";
import { type Attachment, fileTypeName, isPageFile, isVideoFile, LOCAL_IMAGE, localImageSrc, type MessageFile, type MessageImage, splitMessageAttachments, splitQuote } from "../../lib/message-attachments";
import { mentionsAsText } from "../../lib/mentions";
import { dispatchOpenOutput, type Output } from "../../lib/outputs";
import { pageThumbnailDocument } from "../../lib/output-preview";
import type { SelectionHandlers } from "../../lib/transcript-pane";
import { TranscriptQuoteContext } from "../../lib/transcript-quote";
import { annotating, hostConfig, localCopyOf, mediaViewer, openArtifact, openAttachment, openInDefaultApp, openNativeMenu, openReplyFile, openTaskApp, pageHtml, quotedSnippet, removePendingAttachment, retryPendingAttachment } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { CopyButton, MessageActions } from "../../ui/copy-button";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { DocumentShape, Icon } from "../../ui/icons";
import { openImageContextMenu } from "../../ui/image-menu";
import { Skeleton, Spinner } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { createSlideFadeMotion } from "../../ui/panel-slide";
import { ATTACHMENT_CARD_HOVER_SHADOW, ATTACHMENT_CARD_SHADOW, INTERACTION_CURSOR, READING, REMOVE_SHADOW, TEXT_SELECTION_CLASS, VIEWER_CONTROL } from "../../ui/surface-tokens";
import { FindableText } from "./ConversationFind";
import { LoadedImage, NoteTile, openPendingNote, SentNotes, splitNotes, ViewerAnnotate, ViewerPicture } from "../preview/NoteParts";
import { SendQueuedNow } from "./QueuedMessageActions";
import { traceText } from "./WorkTrace";

type Pixels = { width: number; height: number };

export function quantizeThumbnailWidth(width: number): number {
  return Math.max(16, Math.round(width / 16) * 16);
}

export const drawnPages = signal<ReadonlySet<string>>(new Set());

export function AttachmentImage(props: {
  image: Extract<Attachment, { kind: "image" }>;
  among?: readonly Attachment[];
  maxWidth?: number;
  align?: "start" | "end";
}) {
  return (
    <Button
      testID={`message-image-${props.image.attachmentId}`}
      accessibilityLabel={t("attachments.viewNamed", { label: props.image.label })}
      onPress={() => void openAttachment(props.image, props.among ?? [props.image])}
      onContextMenu={(e) => openImageContextMenu(props.image, e)}
      style={{ cursor: INTERACTION_CURSOR.media }}
      class={`${props.align === "end" ? "self-end" : "self-start"} hover:opacity-90 transition-opacity duration-150`}
    >
      <LoadedImage outlined cursor={INTERACTION_CURSOR.media} image={props.image} radius={14} box={(size) => fitImage(size, { width: Math.max(120, Math.min(420, props.maxWidth ?? 420)), height: 320 })} onNatural={notifyTranscriptMediaLoaded} />
    </Button>
  );
}

const CARD = { width: 120, height: 160 };
const CARD_GAP = 8;
const FAN = [
  { left: 8, top: 10, angle: -5 },
  { left: 100, top: 4, angle: 0 },
  { left: 192, top: 10, angle: 5 },
];

function AttachmentCard(props: {
  item: Attachment;
  among: readonly Attachment[];
  raised?: boolean;
  hovered?: boolean;
}) {
  const image = () => (props.item.kind === "image" ? props.item : null);
  const file = () => (props.item.kind === "file" ? props.item : null);
  const openAction = useFallibleAction({ resetOn: () => props.item.attachmentId });
  const opening = openAction.pending;
  const cardHovered = signal(false);
  const isHovered = () => Boolean(props.hovered || cardHovered());
  const open = () => openAction.run(() => openAttachment(props.item, props.among), { fallbackError: t("attachments.loadFailed", { label: props.item.label }) });
  return (
    <Button
      testID={`${image() ? "message-image" : "reply-file"}-${props.item.attachmentId}`}
      accessibilityLabel={image() ? t("attachments.viewNamed", { label: props.item.label }) : t("attachments.openNamed", { label: props.item.label })}
      onPress={() => void open()}
      onMouseEnter={() => cardHovered.set(true)}
      onMouseLeave={() => cardHovered.set(false)}
      onContextMenu={(e) => {
        const value = image();
        if (value) openImageContextMenu(value, e);
      }}
      style={{
        ...CARD,
        cursor: INTERACTION_CURSOR.media,
        borderRadius: 14,
        borderCurve: "continuous",
        boxShadow: isHovered()
          ? ATTACHMENT_CARD_HOVER_SHADOW
          : props.raised
            ? ATTACHMENT_CARD_SHADOW
            : undefined,
        transitionProperty: "box-shadow",
        transitionDuration: reduceMotion() ? "0ms" : "240ms",
      }}
      class="bg-background hover:opacity-95 transition-opacity duration-150"
    >
      <If when={image()}>{(value) => <LoadedImage outlined cursor={INTERACTION_CURSOR.media} image={value()} radius={12} box={() => CARD} />}</If>
      <If when={file()}>
        {(value) => (
          <View class="flex-1 overflow-hidden border-[0.5px] border-hairline bg-foreground/[0.09]" style={{ borderRadius: 12, borderCurve: "continuous" }}>
            <View class="flex-1 items-center justify-center">
              <If when={opening()}>
                <Spinner size={18} />
              </If>
              <If when={!opening()}>
                <DocumentShape height={66} ext={value().ext} />
              </If>
              <If when={isVideoFile(value().ext) && !opening()}>
                <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} class="items-center justify-center">
                  <Icon name="play" size={20} tone="fg" />
                </View>
              </If>
            </View>
            <View class="bg-background/85 px-2 py-1.5" style={{ borderRadius: 10, borderCurve: "continuous" }}>
              <Text class="text-[12px] font-medium text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
                {value().label}
              </Text>
              <Text class="text-[11px] text-muted-foreground">{fileTypeName(value().ext)}</Text>
            </View>
          </View>
        )}
      </If>
    </Button>
  );
}

function PageThumbnail(props: { attachmentId: string; width: number }) {
  const html = signal<string | null>(null);
  const shown = signal(false);
  effect(() => {
    const host = hostConfig();
    const id = props.attachmentId;
    if (!host) return;
    let live = true;
    pageHtml(host, id).then((text) => live && html.set(text), () => {});
    cleanup(() => {
      live = false;
    });
  });
  return (
    <View class="flex-1">
      <If when={!shown()}>
        <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} class="items-center justify-center">
          <DocumentShape height={56} ext="html" />
        </View>
      </If>
      <If when={html()}>
        {(text) => (
          <View class="flex-1 bg-card" style={{ opacity: shown() ? 1 : 0, pointerEvents: "none" }}>
            <WebView
              testID={`output-thumbnail-${props.attachmentId}`}
              html={pageThumbnailDocument(text(), quantizeThumbnailWidth(props.width))}
              allowNavigation={[]}
              incognito
              onLoad={() => shown.set(true)}
              class="flex-1"
            />
          </View>
        )}
      </If>
    </View>
  );
}

export function openOutput(output: Output) {
  dispatchOpenOutput(output, { openTaskApp, openArtifact, openReplyFile, openAttachment });
}

export function OutputCard(props: { output: Output; among: readonly Output[]; width: number; thumbnail: boolean }) {
  const openAction = useFallibleAction({ resetOn: () => props.output.key });
  const opening = openAction.pending;
  const height = () => Math.round(props.width * 0.62);
  const image = () => (props.output.item?.kind === "image" ? props.output.item : null);
  const open = () =>
    openAction.run(
      async () => {
        const { artifact, item } = props.output;
        if (artifact) await openArtifact(artifact);
        else if (item) await openAttachment(item, props.among.flatMap((o) => (o.item ? [o.item] : [])));
      },
      { fallbackError: t("attachments.loadFailed", { label: props.output.name }) },
    );
  return (
    <View class="gap-1" style={{ width: props.width }}>
      <Button
        testID={`artifact-${props.output.key}`}
        disabled={opening()}
        accessibilityLabel={t("attachments.openNamed", { label: props.output.name })}
        onPress={() => void open()}
        onContextMenu={(e) => {
          const value = image();
          if (value) openImageContextMenu(value, e);
        }}
        style={{ cursor: INTERACTION_CURSOR.media }}
        class="gap-1.5 hover:opacity-90 transition-opacity duration-150"
      >
      <View
        class="overflow-hidden border-[0.5px] border-hairline bg-foreground/[0.05]"
        style={{ width: props.width, height: height(), borderRadius: 12, borderCurve: "continuous" }}
      >
        <If when={image()}>{(value) => <LoadedImage cursor={INTERACTION_CURSOR.media} image={value()} radius={12} box={() => ({ width: props.width, height: height() })} />}</If>
        <If when={props.output.type === "page" && props.thumbnail}>
          <PageThumbnail attachmentId={props.output.attachmentId} width={props.width} />
        </If>
        <If when={!image() && !(props.output.type === "page" && props.thumbnail)}>
          <View class="flex-1 items-center justify-center">
            <DocumentShape height={66} ext={/\.([a-z0-9]+)$/i.exec(props.output.name)?.[1]?.toLowerCase() ?? (props.output.type === "video" ? "mp4" : "")} />
            <If when={props.output.type === "video"}>
              <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} class="items-center justify-center">
                <Icon name="play" size={20} tone="fg" />
              </View>
            </If>
          </View>
        </If>
        <If when={opening()}>
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }} class="items-center justify-center bg-background/50">
            <Spinner size={18} />
          </View>
        </If>
      </View>
      <View class="flex-row items-baseline gap-2 px-0.5">
        <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
          {props.output.name}
        </Text>
        <If when={(props.output.artifact?.seq ?? 0) > 1}>
          <Text class="shrink-0 text-[12px] text-muted-foreground">{t("attachments.version", { seq: props.output.artifact?.seq ?? "" })}</Text>
        </If>
      </View>
      </Button>
      <InlineErrorSlot testID={`artifact-error-${props.output.key}`} compact message={openAction.error()} onRetry={() => void open()} onDismiss={openAction.clearError} />
    </View>
  );
}

const FAN_HOVER_DELTA = [
  { dx: -12, dy: -5, angle: -8, scale: 1 },
  { dx: 0, dy: -8, angle: 0, scale: 1.02 },
  { dx: 12, dy: -5, angle: 8, scale: 1 },
];

const STACK_EASE = "cubic-bezier(0.22, 1, 0.36, 1)";

export function AttachmentStack(props: {
  items: readonly Attachment[];
  among?: readonly Attachment[];
  align?: "start" | "end";
  maxWidth?: number;
}) {
  const spread = signal(false);
  const hovered = signal(false);
  const alignStart = () => props.align === "start";
  const fannedCount = () => Math.min(props.items.length, FAN.length);
  const baseFanWidth = () => FAN[Math.max(0, fannedCount() - 1)]!.left + CARD.width + 16;
  const fanStep = () => {
    if (fannedCount() <= 1) return 0;
    const maxW = props.maxWidth;
    if (maxW === undefined || maxW >= baseFanWidth()) return 92;
    return Math.max(24, Math.floor((maxW - CARD.width - 16) / (fannedCount() - 1)));
  };
  const fanBase = (index: number) => {
    const template = FAN[index]!;
    return { left: template.left === 8 ? 8 : 8 + index * fanStep(), top: template.top, angle: template.angle };
  };
  const fanWidth = () => fanBase(Math.max(0, fannedCount() - 1)).left + CARD.width + 16;
  const fanHeight = () => CARD.height + 24;
  const maxCols = () =>
    props.maxWidth !== undefined && props.maxWidth > 0
      ? Math.max(1, Math.min(3, Math.floor((props.maxWidth + CARD_GAP) / (CARD.width + CARD_GAP))))
      : 3;
  const cols = () => Math.min(maxCols(), Math.max(1, props.items.length));
  const rows = () => Math.max(1, Math.ceil(props.items.length / cols()));
  const gridWidth = () => cols() * CARD.width + (cols() - 1) * CARD_GAP;
  const gridHeight = () => rows() * CARD.height + (rows() - 1) * CARD_GAP;
  const canvasWidth = () => (spread() ? gridWidth() : fanWidth());
  const canvasHeight = () => (spread() ? gridHeight() : fanHeight());
  const narrowHover = () => props.maxWidth !== undefined && props.maxWidth < 340;

  const cardPose = (index: number) => {
    if (spread()) {
      const perRow = cols();
      const col = index % perRow;
      const row = Math.floor(index / perRow);
      const rowCount = Math.min(perRow, props.items.length - row * perRow);
      const rowWidth = rowCount * CARD.width + (rowCount - 1) * CARD_GAP;
      const left = alignStart()
        ? col * (CARD.width + CARD_GAP)
        : gridWidth() - rowWidth + col * (CARD.width + CARD_GAP);
      const top = row * (CARD.height + CARD_GAP);
      return { left, top, angle: 0, scale: 1, opacity: 1, zIndex: index + 1 };
    }
    if (index < FAN.length) {
      const base = fanBase(index);
      const rawDelta = hovered() ? FAN_HOVER_DELTA[index]! : { dx: 0, dy: 0, angle: base.angle, scale: 1 };
      const dx = hovered() && narrowHover() ? Math.round(rawDelta.dx * 0.4) : rawDelta.dx;
      return {
        left: base.left + dx,
        top: base.top + rawDelta.dy,
        angle: hovered() ? rawDelta.angle : base.angle,
        scale: rawDelta.scale,
        opacity: 1,
        zIndex: index + 1,
      };
    }
    const anchor = fanBase(FAN.length - 1);
    return {
      left: anchor.left - 10,
      top: anchor.top + 8,
      angle: anchor.angle,
      scale: 0.88,
      opacity: 0,
      zIndex: 0,
    };
  };

  let canvasEl: ViewRef | undefined;
  const animateCanvas = (spring: { stiffness: number; damping: number; mass: number }) => {
    if (!reduceMotion()) {
      canvasEl?.animateLayout({ type: "spring", ...spring });
    }
  };

  const toggle = () => {
    animateCanvas({ stiffness: 320, damping: 32, mass: 1 });
    hovered.set(false);
    spread.update((v) => !v);
  };
  const duration = () => (reduceMotion() ? "0ms" : "320ms");

  return (
    <View testID="attachment-stack" class={`w-full gap-2 ${alignStart() ? "items-start" : "items-end"}`}>
      <View class={`w-full flex-row ${alignStart() ? "justify-start" : "justify-end"}`}>
        <View style={{ minWidth: 112 }} class={`flex-row ${alignStart() ? "justify-start" : "justify-end"}`}>
          <Button
            testID="attachment-stack-toggle"
            onPress={toggle}
            class="flex-row items-center gap-1.5 rounded-md px-1.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
          >
            <Text class="text-[12px] text-muted-foreground">
              {spread() ? t("attachments.collapse") : t("attachments.showAll", { count: props.items.length })}
            </Text>
            <Icon name={spread() ? "layers" : "grid"} size={16} tone="muted" />
          </Button>
        </View>
      </View>
      <View
        ref={(el) => {
          canvasEl = el;
        }}
        testID="attachment-stack-canvas"
        onMouseEnter={() => {
          if (!spread()) {
            animateCanvas({ stiffness: 380, damping: 34, mass: 0.9 });
            hovered.set(true);
          }
        }}
        onMouseLeave={() => {
          animateCanvas({ stiffness: 380, damping: 34, mass: 0.9 });
          hovered.set(false);
        }}
        style={{
          position: "relative",
          width: canvasWidth(),
          height: canvasHeight(),
        }}
      >
        <View
          testID={spread() ? "attachment-grid" : "attachment-fan"}
          style={{ position: "absolute", top: 0, left: 0, width: 1, height: 1, pointerEvents: "none" }}
        />
        <Each of={props.items} key={(item) => item.key}>
          {(item, index) => {
            const pose = computed(() => cardPose(index()));
            const interactive = () => spread() || index() < FAN.length;
            return (
              <View
                style={{
                  position: "absolute",
                  left: pose().left,
                  top: pose().top,
                  opacity: pose().opacity,
                  zIndex: pose().zIndex,
                  pointerEvents: interactive() ? "auto" : "none",
                  transform: `rotate(${pose().angle}deg) scale(${pose().scale})`,
                  transitionProperty: "opacity, transform",
                  transitionDuration: duration(),
                  transitionTimingFunction: STACK_EASE,
                }}
              >
                <AttachmentCard
                  raised
                  hovered={!spread() && hovered()}
                  item={item()}
                  among={props.among ?? props.items}
                />
              </View>
            );
          }}
        </Each>
      </View>
    </View>
  );
}

const TILE = 56;
const REMOVE_OVERHANG = 6;
const FILE_TILE = "overflow-hidden bg-foreground/[0.07] hover:bg-foreground/[0.12]";
const extOf = (name: string) => /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? "";

function FileTile(props: { name: string; ext: string; detail: string; busy: boolean; failed?: boolean }) {
  return (
    <View testID="file-tile" class="flex-row items-center gap-3 pl-3.5 pr-4" style={{ height: TILE }}>
      <View class="w-6 shrink-0 items-center">
        <If when={props.busy} else={<DocumentShape height={32} ext={props.ext} />}>
          <Spinner size={16} />
        </If>
      </View>
      <View class="min-w-0 max-w-[200px] shrink">
        <Text class="text-[13px] leading-[17px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
          {props.name}
        </Text>
        <Text class={`text-[12px] leading-[16px] ${props.failed ? "text-status-error" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

function PendingTile(props: { file: PendingAttachment; scope?: string }) {
  const ext = () => extOf(props.file.fileName);
  const failed = () => Boolean(props.file.error);
  const image = () =>
    props.file.mimeType.startsWith("image/") && props.file.attachmentId && !failed()
      ? { attachmentId: props.file.attachmentId, label: props.file.fileName, mime: props.file.mimeType }
      : null;
  const item = (): Attachment | null => {
    const { attachmentId, fileName } = props.file;
    const picture = image();
    if (picture) return { kind: "image", key: attachmentId!, ...picture };
    return attachmentId ? { kind: "file", key: attachmentId, attachmentId, label: fileName, ext: ext() } : null;
  };
  const note = () => (props.file.note ? { ...props.file, note: props.file.note } : null);
  const copyableImage = () =>
    image() ??
    (props.file.note && props.file.attachmentId && !failed()
      ? { attachmentId: props.file.attachmentId, label: props.file.note.body, mime: props.file.mimeType || "image/png" }
      : null);
  const press = () => {
    if (failed()) return void retryPendingAttachment(props.file.id, props.scope);
    if (props.file.note) return openPendingNote(props.file);
    const ready = item();
    if (ready) void openAttachment(ready);
  };
  return (
    <View class="group shrink-0">
      <NativeTooltip text={props.file.error ?? props.file.note?.body ?? props.file.fileName}>
        <Button
          testID={`pending-${props.file.id}`}
          accessibilityLabel={`${failed() ? t("attachments.reupload") : t("attachments.view")} ${props.file.fileName}`}
          onPress={press}
          onContextMenu={(e) => {
            const value = copyableImage();
            if (value) openImageContextMenu(value, e);
          }}
          style={{
            height: TILE,
            borderRadius: 12,
            borderCurve: "continuous",
            ...(image() || note() || item() ? { cursor: INTERACTION_CURSOR.media } : {}),
          }}
          class={`${FILE_TILE} ${image() ? "hover:opacity-90 transition-opacity duration-150" : ""}`}
        >
          <If when={note()}>{(file) => <NoteTile file={file()} />}</If>
          <If
            when={note() ? null : image()}
            else={
              note() ? null : <FileTile
                name={props.file.fileName}
                ext={ext()}
                busy={props.file.uploading}
                failed={failed()}
                detail={props.file.uploading ? t("attachments.uploading") : failed() ? t("attachments.uploadFailedRetry") : fileTypeName(ext())}
              />
            }
          >
            {(value) => <LoadedImage outlined cursor={INTERACTION_CURSOR.media} image={value()} radius={12} box={() => ({ width: TILE, height: TILE })} />}
          </If>
        </Button>
      </NativeTooltip>
      <Button
        testID={`remove-${props.file.id}`}
        accessibilityLabel={t("attachments.removeNamed", { name: props.file.fileName })}
        onPress={() => removePendingAttachment(props.file.id, props.scope)}
        style={{ position: "absolute", top: -REMOVE_OVERHANG, right: -REMOVE_OVERHANG, boxShadow: REMOVE_SHADOW }}
        class={`h-5 w-5 items-center justify-center rounded-full bg-background focus-visible:opacity-100 active:bg-muted ${failed() ? "" : "opacity-0 group-hover:opacity-100"}`}
      >
        <Icon name="close" size={12} tone="fg" />
      </Button>
    </View>
  );
}

export function PendingAttachments(props: { files: readonly PendingAttachment[]; scope?: string; testID?: string }) {
  let row: ScrollRef | undefined;
  let known = untracked(() => props.files.length);
  return (
    <AppScroll
      testID={props.testID ?? "pending-attachments"}
      ref={(r: ScrollRef) => {
        row = r;
      }}
      horizontal
      fadeEdges
      scrollbar={false}
      class="w-full"
      style={{ height: TILE + REMOVE_OVERHANG, marginTop: -4 }}
    >
      <View
        class="flex-row gap-2 pl-0.5"
        style={{ paddingTop: REMOVE_OVERHANG, paddingRight: REMOVE_OVERHANG }}
        onLayout={() => {
          if (props.files.length > known) row?.scrollToEnd({ animated: !reduceMotion() });
          known = props.files.length;
        }}
      >
        <Each of={props.files} key={(file) => file.id}>
          {(file) => <PendingTile file={file()} scope={props.scope} />}
        </Each>
      </View>
    </AppScroll>
  );
}

export function QuoteBlock(props: { text: string; lines?: number }) {
  return (
    <View testID="quote-block" class="flex-row min-w-0 max-w-full gap-2.5">
      <View class="w-[2px] shrink-0 rounded-full bg-foreground/[0.18]" />
      <Text class="min-w-0 shrink text-[13px] text-muted-foreground leading-[20px]" style={{ numberOfLines: props.lines ?? 4 }}>
        {props.text}
      </Text>
    </View>
  );
}

export function ArtifactFileCard(props: { artifact: import("../../api/types").CairnArtifact; testID?: string }) {
  return (
    <FileCard
      testID={props.testID ?? `artifact-${props.artifact.id}`}
      label={props.artifact.fileName}
      ext={/\.([a-z0-9]+)$/i.exec(props.artifact.fileName)?.[1]?.toLowerCase() ?? ""}
      align="fill"
      onOpen={() => openArtifact(props.artifact)}
    />
  );
}

export function OutputFile(props: { output: Output; width: number }) {
  const item = () => props.output.item!;
  return (
    <View style={{ width: props.width }}>
      <FileCard
        testID={`artifact-${props.output.key}`}
        label={props.output.name}
        ext={/\.([a-z0-9]+)$/i.exec(props.output.name)?.[1]?.toLowerCase() ?? ""}
        align="fill"
        onOpen={() => openAttachment(item())}
      />
    </View>
  );
}

export function FileCard(props: {
  testID: string;
  label: string;
  ext: string;
  detail?: string;
  align?: "start" | "end" | "fill";
  onOpen: () => Promise<void>;
}) {
  const openAction = useFallibleAction({ resetOn: () => props.testID });
  const opening = openAction.pending;
  const open = () => openAction.run(() => props.onOpen(), { fallbackError: t("attachments.loadFailed", { label: props.label }) });
  return (
    <View class={`max-w-full gap-1 ${props.align === "fill" ? "w-full" : props.align === "end" ? "self-end" : "self-start"}`}>
      <Button
        testID={props.testID}
        accessibilityLabel={t("attachments.openNamed", { label: props.label })}
        disabled={opening()}
        onPress={() => void open()}
        style={{ borderRadius: 12, borderCurve: "continuous", cursor: INTERACTION_CURSOR.media }}
        class={`max-w-full ${props.align === "fill" ? "w-full" : ""} ${FILE_TILE}`}
      >
        <FileTile name={props.label} ext={props.ext} busy={opening()} detail={opening() ? t("attachments.opening") : (props.detail ?? fileTypeName(props.ext))} />
      </Button>
      <InlineErrorSlot testID={`${props.testID}-error`} compact message={openAction.error()} onRetry={() => void open()} onDismiss={openAction.clearError} />
    </View>
  );
}

export function ReplyFile(props: { part: MessageFile; align?: "start" | "end" }) {
  return (
    <FileCard
      testID={`reply-file-${props.part.attachmentId}`}
      label={props.part.label}
      ext={props.part.ext}
      align={props.align}
      onOpen={() => openAttachment(props.part)}
    />
  );
}

const PAGE_CARD = { width: 320, picture: 180 };

export function PageCard(props: { part: MessageFile; drawn: boolean; align?: "start" | "end"; maxWidth?: number }) {
  const openAction = useFallibleAction({ resetOn: () => props.part.attachmentId });
  const opening = openAction.pending;
  const cardWidth = () =>
    props.maxWidth !== undefined && props.maxWidth > 0
      ? Math.min(PAGE_CARD.width, Math.max(180, Math.floor(props.maxWidth)))
      : PAGE_CARD.width;
  const pictureHeight = () => Math.round((cardWidth() / PAGE_CARD.width) * PAGE_CARD.picture);
  const alignClass = () => (props.align === "end" ? "self-end" : "self-start");
  const width = signal(PAGE_CARD.width);
  const open = () => openAction.run(() => openAttachment(props.part), { fallbackError: t("attachments.loadFailed", { label: props.part.label }) });
  return (
    <View class={`max-w-full ${alignClass()} gap-1`} style={{ width: cardWidth() }}>
      <Button
        testID={`page-card-${props.part.attachmentId}`}
        accessibilityLabel={t("attachments.openNamed", { label: props.part.label })}
        onPress={() => void open()}
        onLayout={(e) => {
          const next = quantizeThumbnailWidth(e.bounds.size.width);
          if (next > 0 && untracked(width) !== next) width.set(next);
        }}
        style={{ width: cardWidth(), borderRadius: 12, borderCurve: "continuous", cursor: INTERACTION_CURSOR.media }}
        class={`max-w-full ${alignClass()} ${FILE_TILE}`}
      >
        <View testID="page-card-picture" class="w-full border-b-[0.5px] border-hairline" style={{ height: pictureHeight() }}>
          <If when={props.drawn} else={<View class="flex-1 items-center justify-center"><DocumentShape height={56} ext="html" /></View>}>
            <PageThumbnail attachmentId={props.part.attachmentId} width={width()} />
          </If>
        </View>
        <FileTile name={props.part.label} ext={props.part.ext} busy={opening()} detail={opening() ? t("attachments.opening") : fileTypeName(props.part.ext)} />
      </Button>
      <InlineErrorSlot testID={`page-card-error-${props.part.attachmentId}`} compact message={openAction.error()} onRetry={() => void open()} onDismiss={openAction.clearError} />
    </View>
  );
}

export function AttachmentRun(props: {
  items: readonly Attachment[];
  among?: readonly Attachment[];
  align?: "start" | "end";
  maxWidth?: number;
  allowPageCard?: boolean;
  drawnPages?: ReadonlySet<string>;
  compact?: boolean;
  maxCompactItems?: number;
}) {
  const compactLimit = () => Math.max(1, props.maxCompactItems ?? 3);
  const compactShown = () => props.items.slice(0, compactLimit());
  const compactOverflow = () => Math.max(0, props.items.length - compactShown().length);
  const first = () => (props.items.length === 1 ? props.items[0]! : null);
  const page = () => {
    const item = first();
    if (!item || item.kind !== "file" || props.allowPageCard === false) return null;
    return isPageFile(item.ext) ? item : null;
  };
  const image = () => {
    const item = first();
    return item?.kind === "image" ? item : null;
  };
  const file = () => {
    const item = first();
    if (!item || item.kind !== "file" || page()) return null;
    return item;
  };
  const gallery = () => props.among ?? props.items;
  const isDrawn = (id: string) => (props.drawnPages ?? drawnPages()).has(id);
  return (
    <If
      when={Boolean(props.compact)}
      else={
        <>
          <If when={image()}>{(value) => <AttachmentImage image={value()} maxWidth={props.maxWidth} align={props.align} among={gallery()} />}</If>
          <If when={page()}>{(value) => <PageCard part={value()} drawn={isDrawn(value().attachmentId)} align={props.align} maxWidth={props.maxWidth} />}</If>
          <If when={file()}>{(value) => <ReplyFile part={value()} align={props.align} />}</If>
          <If when={props.items.length > 1}>
            <AttachmentStack items={props.items} align={props.align} maxWidth={props.maxWidth} among={gallery()} />
          </If>
        </>
      }
    >
      <If when={props.items.length > 0}>
        <View testID="attachment-compact-run" class="flex-row items-center gap-1">
          <Each of={compactShown()} key={(item) => item.key}>
            {(item) => {
              const img = () => (item().kind === "image" ? item() as Extract<Attachment, { kind: "image" }> : null);
              const fil = () => (item().kind === "file" ? item() as MessageFile : null);
              return (
                <NativeTooltip text={item().label}>
                  <Button
                    testID={`${img() ? "compact-attachment-image" : "compact-attachment-file"}-${item().attachmentId}`}
                    accessibilityLabel={img() ? t("attachments.viewNamed", { label: item().label }) : t("attachments.openNamed", { label: item().label })}
                    onPress={() => void openAttachment(item(), gallery())}
                    onContextMenu={(e) => {
                      const v = img();
                      if (v) openImageContextMenu(v, e);
                    }}
                    style={{ width: 22, height: 22, borderRadius: 5, borderCurve: "continuous", cursor: INTERACTION_CURSOR.media }}
                    class="shrink-0 overflow-hidden items-center justify-center bg-foreground/[0.07] hover:opacity-85 transition-opacity duration-150"
                  >
                    <If when={img()}>{(value) => <LoadedImage outlined cursor={INTERACTION_CURSOR.media} image={value()} radius={5} box={() => ({ width: 22, height: 22 })} />}</If>
                    <If when={fil()}>{(value) => <DocumentShape height={16} ext={value().ext} />}</If>
                  </Button>
                </NativeTooltip>
              );
            }}
          </Each>
          <If when={compactOverflow() > 0}>
            <View
              testID="attachment-compact-overflow"
              style={{ borderCurve: "continuous" }}
              class="h-[22px] min-w-[22px] shrink-0 items-center justify-center rounded-[5px] bg-foreground/[0.08] px-1"
            >
              <Text class="text-[10px] font-medium text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {`+${compactOverflow()}`}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </If>
  );
}

const wordsOf = (body: string) => body || t("attachments.emptyMessage");

export const userWords = (text: string) => wordsOf(splitQuote(splitMessageAttachments(text).text).body);

export function UserBubble(props: {
  text: string;
  briefing?: string;
  at?: string | number | null;
  findKey?: string;
  selectionHandlers?: SelectionHandlers;
  origin?: { label: string; testID?: string; onPress?: () => void } | null;
  queued?: boolean;
  queuedId?: string;
  offlineStatus?: OutboxItemStatus;
  offlineError?: string | null;
  hideFooter?: boolean;
  groupedPrev?: boolean;
  groupedNext?: boolean;
  onSendNow?: () => void;
  onRetry?: () => void;
  onWithdraw?: () => void;
}) {
  const text = computed(() => props.text);
  const parts = computed(() => {
    const split = splitMessageAttachments(text());
    const { notes, rest } = splitNotes(split.attachments);
    return { text: split.text, attachments: rest, notes };
  });
  const notes = () => parts().notes;
  const quoted = computed(() => splitQuote(parts().text));
  const quoteHandler = TranscriptQuoteContext();
  const width = signal(520);
  const hasBriefing = () => Boolean(props.briefing && props.briefing.trim().length > 0);
  const copyPayload = () => [mentionsAsText(parts().text), props.briefing ?? ""].filter(Boolean).join("\n\n");
  const formattedTime = () => formatMessageTime(props.at);
  const cornerClass = () => {
    if (props.groupedPrev && props.groupedNext) return "rounded-[14px] rounded-tr-[6px] rounded-br-[6px]";
    if (props.groupedPrev) return "rounded-[14px] rounded-tr-[6px]";
    if (props.groupedNext) return "rounded-[14px] rounded-br-[6px]";
    return "rounded-[14px]";
  };
  const openBubbleMenu = (e: { pagePosition: { x: number; y: number } }) => {
    const payload = copyPayload();
    if (!payload) return;
    openNativeMenu(
      [
        {
          label: traceText().copyMessage,
          symbol: "doc.on.doc",
          onSelect: () => {
            void Clipboard.writeText(payload);
          },
        },
        {
          label: t("convPane.quoteFollowup"),
          symbol: "quote.bubble",
          onSelect: () => {
            const snippet = { msgId: props.findKey ?? "user", text: payload };
            if (quoteHandler) quoteHandler.onQuote(snippet);
            else quotedSnippet.set(snippet);
          },
        },
      ],
      e.pagePosition,
    );
  };
  const renderOriginBadge = (origin: NonNullable<typeof props.origin>) => {
    const inner = (
      <>
        <Icon name="message" size={12} tone="muted" />
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {origin.label}
        </Text>
        <If when={Boolean(origin.onPress)}>
          <Icon name="chevron-right" size={12} tone="muted" />
        </If>
      </>
    );
    const badge = origin.onPress ? (
      <Button
        testID={origin.testID ?? "task-origin-link"}
        onPress={origin.onPress}
        style={{ cursor: INTERACTION_CURSOR.link }}
        class="shrink-0 flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        {inner}
      </Button>
    ) : (
      <View
        testID={origin.testID ?? "coordinator-message-origin"}
        class="shrink-0 flex-row items-center gap-1 rounded-md px-1.5 py-0.5 hover:bg-foreground/[0.055]"
      >
        {inner}
      </View>
    );
    const briefingText = props.briefing?.trim();
    return (
      <NativeTooltip
        testID="coordinator-briefing-tooltip"
        placement="top"
        delay={160}
        maxWidth={360}
        text={briefingText ? undefined : t("attachments.noBriefing")}
        content={
          briefingText ? (
            <View class="max-w-[332px] gap-1.5 py-0.5">
              <View class="flex-row items-center gap-1">
                <Icon name="message" size={12} tone="muted" />
                <Text class="text-[11px] font-medium text-muted-foreground">
                  {t("attachments.coordinatorBriefing")}
                </Text>
              </View>
              <Text
                class="text-[12px] leading-[18px] text-popover-foreground"
                style={{ numberOfLines: 14, userSelect: "text" }}
              >
                {briefingText}
              </Text>
            </View>
          ) : undefined
        }
      >
        {badge}
      </NativeTooltip>
    );
  };
  return (
    <View class="group w-full max-w-[76%] items-end gap-1.5" onLayout={(e) => { if (e.bounds.size.width > 0) width.set(e.bounds.size.width); }}>
      <AttachmentRun items={parts().attachments} among={parts().attachments} align="end" maxWidth={width()} allowPageCard />
      <If when={parts().text.length > 0 || notes().length > 0 || hasBriefing() || parts().attachments.length === 0}>
        <View
          testID="user-bubble"
          onContextMenu={openBubbleMenu}
          class={`max-w-full min-w-0 gap-2 ${cornerClass()} bg-bubble-user px-3 py-1.5 ${props.queued || props.offlineStatus ? "opacity-50" : ""}`}
          style={{ borderCurve: "continuous" }}
        >
          <If when={quoted().quote}>{(quote) => <QuoteBlock text={mentionsAsText(quote())} />}</If>
          <If when={notes().length > 0}>
            <SentNotes notes={notes()} onOpen={(note) => void openAttachment(note, notes())} />
          </If>
          <If when={quoted().body.length > 0 || (!quoted().quote && notes().length === 0)}>
            <View selectable onSelectionChange={props.selectionHandlers?.forMessage(props.findKey)} onContextMenu={openBubbleMenu} class="min-w-0 max-w-full">
              <FindableText
                findKey={props.findKey}
                plain={wordsOf(quoted().body || (hasBriefing() ? props.briefing!.trim() : ""))}
                class={`${READING} ${TEXT_SELECTION_CLASS} text-bubble-user-foreground/85`}
              />
            </View>
          </If>
        </View>
      </If>
      <If when={props.queued ? props.onSendNow : undefined}>
        {(send) => <SendQueuedNow queuedId={props.queuedId} onSend={send()} />}
      </If>
      <If when={props.offlineStatus && props.onRetry}>
        <SendQueuedNow
          queuedId={props.queuedId}
          testID={props.queuedId ? `offline-retry-${props.queuedId}` : "offline-retry"}
          label={props.offlineStatus === "failed" ? t("attachments.retry") : t("attachments.sendNow")}
          disabled={props.offlineStatus === "sending"}
          onSend={props.onRetry!}
        />
      </If>
      <If
        when={
          !props.hideFooter &&
          !props.queued &&
          !props.offlineStatus &&
          (parts().text.length > 0 || hasBriefing() || Boolean(props.origin))
        }
      >
        <MessageActions
          testID="copy-message"
          text={copyPayload}
          label={traceText().copyMessage}
          copiedLabel={traceText().copied}
          time={formattedTime()}
          trailing={
            props.origin ? (
              <View class="flex-row items-center gap-1">
                <If when={Boolean(formattedTime())}>
                  <Text class="text-[12px] text-muted-foreground/60 opacity-0 group-hover:opacity-100">·</Text>
                </If>
                {renderOriginBadge(props.origin)}
              </View>
            ) : undefined
          }
          class="-mb-2 pr-1.5"
        />
      </If>
    </View>
  );
}

function toVideoUrl(path: string): string {
  if (/^[a-z]+:\/\//i.test(path)) return path;
  return `file://${encodeURI(path.startsWith("/") ? path : `/${path}`)}`;
}

function ViewerVideo(props: { file: MessageFile; width: number; height: number }) {
  const src = signal<string | null>(null);
  const natural = signal<Pixels | null>(null);
  const failed = signal(false);
  effect(() => {
    const host = hostConfig();
    if (!host) return;
    let live = true;
    localCopyOf(host, props.file)
      .then((path) => live && src.set(path))
      .catch(() => live && failed.set(true));
    cleanup(() => {
      live = false;
    });
  });
  const box = () => {
    const size = natural() ?? { width: 1280, height: 720 };
    const scale = Math.min(props.width / size.width, props.height / size.height);
    return { width: Math.round(size.width * scale), height: Math.round(size.height * scale) };
  };
  return (
    <View testID="viewer-video" style={{ ...box(), borderRadius: 10, overflow: "hidden" }} class="items-center justify-center">
      <If when={!src() && !failed()}>
        <Spinner size={22} />
      </If>
      <If when={failed()}>
        <Text class="text-[13px] text-white/70">{t("attachments.cannotPlay", { label: props.file.label })}</Text>
      </If>
      <If when={failed() ? null : src()}>
        {(path) => (
          <Video
            src={toVideoUrl(path())}
            controls
            onLoad={(e) => natural.set(e.size)}
            onError={() => failed.set(true)}
            style={{ width: box().width, height: box().height }}
          />
        )}
      </If>
    </View>
  );
}

import { notifyStageCanvasPress, stagePortalCapturingKeys, stagePortalTailOpen, tuckStagePortalTail } from "../../lib/stage-portal";

export function MediaViewer(props: { width: number; height: number }) {
  const shown = () => mediaViewer();
  const isOpen = computed(() => shown() !== null);
  const current = () => shown()?.items[shown()!.index] ?? null;
  const count = () => shown()?.items.length ?? 0;
  const switchDir = linkedSignal<-1 | 0 | 1>(() => {
    void isOpen();
    return 0;
  });
  const lastFittedBox = linkedSignal<Pixels | null>(() => {
    void isOpen();
    return null;
  });
  const close = () => mediaViewer.set(null);
  const step = (by: number) => {
    switchDir.set(by < 0 ? -1 : 1);
    mediaViewer.update((v) => (v ? { ...v, index: (v.index + by + v.items.length) % v.items.length } : v));
  };
  const room = () => ({ width: props.width - 168, height: props.height - 136 });
  const motion = createMotion({ initial: { opacity: 1 } });
  const slideMotion = createSlideFadeMotion();
  effect(() => {
    if (!isOpen()) return;
    if (reduceMotion()) {
      motion.reset();
      return;
    }
    void motion.play({ duration: 120, easing: Easing.out(Easing.cubic), keyframes: { opacity: [0, 1] } });
  });
  let prevAttachmentId: string | null = null;
  effect(() => {
    const id = current()?.attachmentId ?? null;
    if (!id) {
      prevAttachmentId = null;
      return;
    }
    const view = untracked(shown);
    const host = untracked(hostConfig);
    if (view && host && view.items.length > 1) {
      for (const offset of [-1, 1]) {
        const neighbor = view.items[(view.index + offset + view.items.length) % view.items.length];
        if (neighbor?.kind === "image") {
          void prefetchAttachmentSource(host, neighbor);
        }
      }
    }
    const dir = untracked(switchDir);
    if (prevAttachmentId !== null && prevAttachmentId !== id && dir !== 0 && !reduceMotion()) {
      void slideMotion.play({
        duration: 160,
        easing: Easing.out(Easing.cubic),
        keyframes: { opacity: [0.35, 1], translateX: [dir * 16, 0] },
      });
    } else {
      slideMotion.reset();
    }
    prevAttachmentId = id;
  });
  effect(() => {
    if (!isOpen() || annotating() === current()?.attachmentId || stagePortalCapturingKeys()) return;
    cleanup(keymap.bind({ escape: close, left: () => step(-1), right: () => step(1), space: close }, { when: "always", overFocused: true }));
  });
  const arrow = (side: "left" | "right") => (
    <Button
      testID={`media-viewer-${side}`}
      accessibilityLabel={side === "left" ? t("attachments.previous") : t("attachments.next")}
      onPress={() => step(side === "left" ? -1 : 1)}
      style={{
        position: "absolute",
        top: props.height / 2 - 22,
        ...(side === "left" ? { left: 24 } : { right: 24 }),
        ...VIEWER_CONTROL.style,
      }}
      class={`h-11 w-11 items-center justify-center rounded-full ${VIEWER_CONTROL.class}`}
    >
      <Icon name={side === "left" ? "back" : "forward"} size={20} tone="viewer" />
    </Button>
  );
  return (
    <If when={current()}>
      {(item) => (
        <View
          testID="media-viewer"
          class="items-center justify-center bg-viewer"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, zIndex: 20, ...motion.style }}
          onPress={() => {
            if (stagePortalTailOpen()) return tuckStagePortalTail();
            if (stagePortalCapturingKeys()) return notifyStageCanvasPress();
            if (annotating() === item().attachmentId) return annotating.set(null);
            close();
          }}
        >
          <View
            testID="media-viewer-stage"
            class="items-center justify-center"
            style={{
              ...slideMotion.style,
              ...(lastFittedBox() ? { minWidth: lastFittedBox()!.width, minHeight: lastFittedBox()!.height } : {}),
            }}
          >
            <Each of={[item()]} key={(it) => it.attachmentId}>
              {(it) => {
                const image = () => {
                  const value = it();
                  return value.kind === "image" ? value : null;
                };
                const video = () => {
                  const value = it();
                  return value.kind === "file" ? value : null;
                };
                return (
                  <View
                    onLayout={(e) => {
                      const w = Math.round(e.bounds.size.width);
                      const h = Math.round(e.bounds.size.height);
                      if (w > 0 && h > 0 && !(w === 240 && h === 150)) {
                        const prev = untracked(lastFittedBox);
                        if (!prev || prev.width !== w || prev.height !== h) {
                          lastFittedBox.set({ width: w, height: h });
                        }
                      }
                    }}
                  >
                    <If when={image()}>{(value) => <ViewerPicture image={value()} room={room()} />}</If>
                    <If when={video()}>{(value) => <ViewerVideo file={value()} width={room().width} height={room().height} />}</If>
                  </View>
                );
              }}
            </Each>
          </View>
          <If when={count() > 1}>{arrow("left")}</If>
          <If when={count() > 1}>{arrow("right")}</If>
          <View
            style={{
              position: "absolute", top: 16 + barTop(),
              ...(isPhone ? { left: 16 } : { alignSelf: "center" }),
              maxWidth: isPhone ? props.width - 190 : Math.max(240, props.width - 380),
              ...VIEWER_CONTROL.style,
            }}
            class={`h-9 flex-row items-center gap-2.5 rounded-full px-4 ${VIEWER_CONTROL.plain}`}
          >
            <Text class="shrink text-[14px] font-medium text-white" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
              {item().label}
            </Text>
            <If when={count() > 1}>
              <Text class="shrink-0 text-[13px] font-medium text-white/75" style={{ fontVariant: ["tabular-nums"] }}>
                {`${(shown()?.index ?? 0) + 1} / ${count()}`}
              </Text>
            </If>
          </View>
          <View class="flex-row items-center gap-2.5" style={{ position: "absolute", top: 16 + barTop(), right: isPhone ? 16 : 20 }}>
            <If when={!isPhone && !evalReadOnly()}>
              <ViewerAnnotate attachmentId={item().attachmentId} />
            </If>
            <If when={!evalReadOnly()}>
              <Button
                testID="media-viewer-open"
                onPress={() => void openInDefaultApp(item())}
                style={VIEWER_CONTROL.style}
                class={`h-9 flex-row items-center gap-1.5 rounded-full px-4 ${VIEWER_CONTROL.class}`}
              >
                <Icon name="external-link" size={15} tone="viewer" />
                <Text class="text-[13px] font-medium text-white">{isPhone ? t("phone.share") : t("attachments.openDefault")}</Text>
              </Button>
            </If>
            <Button
              testID="media-viewer-close"
              accessibilityLabel={t("attachments.close")}
              onPress={close}
              style={VIEWER_CONTROL.style}
              class={`h-9 w-9 items-center justify-center rounded-full ${VIEWER_CONTROL.class}`}
            >
              <Icon name="close" size={18} tone="viewer" />
            </Button>
          </View>
        </View>
      )}
    </If>
  );
}
