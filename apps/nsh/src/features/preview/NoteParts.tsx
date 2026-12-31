import { cleanup, computed, effect, Image, linkedSignal, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { parseArtifactNoteLabel } from "../../../../../packages/shared/src/protocol/artifact-note";
import { attachmentSource, getCachedAttachmentSource } from "../../api/cairn-client";
import type { PendingAttachment } from "../../api/types";
import { t } from "../../i18n";
import { fitImage } from "../../lib/image-layout";
import { picturePage } from "../../lib/annotate-page";
import { type Attachment, LOCAL_IMAGE, localImageSrc, type MessageImage } from "../../lib/message-attachments";
import { annotating, findNoteTarget, hostConfig, noteTargetOf, openNote, readySurfaces } from "../../store/app-store";
import { Icon } from "../../ui/icons";
import { openImageContextMenu } from "../../ui/image-menu";
import { Skeleton, Spinner } from "../../ui/loading";
import { INTERACTION_CURSOR, READING, VIEWER_CONTROL } from "../../ui/surface-tokens";
import { AnnotatedPage } from "./AnnotatedPage";

type Pixels = { width: number; height: number };

const NATURAL_SIZE_CACHE_MAX = 64;
const naturalSizeCache = new Map<string, Pixels>();

function rememberNaturalSize(attachmentId: string, size: Pixels): void {
  if (!attachmentId || size.width <= 0 || size.height <= 0) return;
  naturalSizeCache.delete(attachmentId);
  naturalSizeCache.set(attachmentId, size);
  while (naturalSizeCache.size > NATURAL_SIZE_CACHE_MAX) {
    const oldest = naturalSizeCache.keys().next().value;
    if (oldest === undefined) break;
    naturalSizeCache.delete(oldest);
  }
}

function getCachedNaturalSize(attachmentId: string): Pixels | null {
  const hit = naturalSizeCache.get(attachmentId);
  if (!hit) return null;
  naturalSizeCache.delete(attachmentId);
  naturalSizeCache.set(attachmentId, hit);
  return hit;
}

export function LoadedImage(props: {
  outlined?: boolean;
  image: MessageImage;
  box: (natural: Pixels | null) => Pixels;
  radius: number;
  cursor?: "pointer" | "default";
  onNatural?: (size: Pixels) => void;
}) {
  const sourceKey = computed(() => {
    const host = hostConfig();
    const image = props.image;
    return `${host?.url ?? ""}|${image.attachmentId}|${image.mime}`;
  });
  const resolveSync = (): { src: string | null; natural: Pixels | null; needsFetch: boolean } => {
    const image = props.image;
    if (image.attachmentId.startsWith(LOCAL_IMAGE)) {
      return {
        src: localImageSrc(image.attachmentId.slice(LOCAL_IMAGE.length)),
        natural: getCachedNaturalSize(image.attachmentId),
        needsFetch: false,
      };
    }
    const host = hostConfig();
    if (!host) return { src: null, natural: null, needsFetch: false };
    const warm = getCachedAttachmentSource(image.attachmentId, host, image.mime);
    if (warm) {
      return {
        src: warm,
        natural: getCachedNaturalSize(image.attachmentId),
        needsFetch: false,
      };
    }
    return { src: null, natural: null, needsFetch: true };
  };
  const src = linkedSignal<string | null>(() => {
    void sourceKey();
    return resolveSync().src;
  });
  const natural = linkedSignal<Pixels | null>(() => {
    void sourceKey();
    return resolveSync().natural;
  });
  const failed = linkedSignal<boolean>(() => {
    void sourceKey();
    return false;
  });
  effect(() => {
    void sourceKey();
    const host = hostConfig();
    const image = props.image;
    if (image.attachmentId.startsWith(LOCAL_IMAGE) || !host) return;
    if (getCachedAttachmentSource(image.attachmentId, host, image.mime)) return;
    let live = true;
    attachmentSource(host, image.attachmentId, image.mime)
      .then((uri) => live && src.set(uri))
      .catch(() => live && failed.set(true));
    cleanup(() => {
      live = false;
    });
  });
  const box = () => props.box(natural());
  const cursorStyle = () => (props.cursor ? { cursor: props.cursor } : {});
  return (
    <View style={{ width: box().width, height: box().height, ...cursorStyle() }}>
      <If when={!natural() && !failed()}>
        <View testID={`image-loading-${props.image.attachmentId}`} style={{ position: "absolute", top: 0, left: 0 }}>
          <Skeleton width={box().width} height={box().height} radius={props.radius} />
        </View>
      </If>
      <If when={src() && !failed()}>
        <Image
          src={src()!}
          accessibilityLabel={props.image.label}
          onLoad={(e) => {
            rememberNaturalSize(props.image.attachmentId, e.size);
            natural.set(e.size);
            props.onNatural?.(e.size);
          }}
          onError={() => failed.set(true)}
          style={{
            width: box().width,
            height: box().height,
            borderRadius: props.radius,
            objectFit: "cover",
            opacity: natural() ? 1 : 0,
            ...cursorStyle(),
          }}
        />
      </If>
      <If when={props.outlined && natural() && !failed()}>
        <View
          class="border-[0.5px] border-hairline"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: props.radius, pointerEvents: "none" }}
        />
      </If>
      <If when={failed()}>
        <View class="flex-1 items-center justify-center gap-1.5 bg-foreground/[0.05] px-3" style={{ borderRadius: props.radius }}>
          <Icon name="image" size={18} tone="muted" />
          <If when={box().width > 80}>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {t("attachments.loadFailed", { label: props.image.label })}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}

export type SentNote = Extract<Attachment, { kind: "image" }> & { n: number; body: string };

export function splitNotes(items: readonly Attachment[]): { notes: SentNote[]; rest: Attachment[] } {
  const notes: SentNote[] = [];
  const rest: Attachment[] = [];
  for (const item of items) {
    const note = item.kind === "image" ? parseArtifactNoteLabel(item.label) : null;
    if (note && item.kind === "image") notes.push({ ...item, ...note });
    else rest.push(item);
  }
  return { notes, rest };
}

function NoteCrop(props: { image: MessageImage | null; n: number; side: number; busy?: boolean; failed?: boolean; cursor?: "pointer" | "default" }) {
  return (
    <View class="shrink-0 items-center justify-center bg-foreground/[0.06]" style={{ width: props.side, height: props.side, borderRadius: 8, overflow: "hidden", ...(props.cursor ? { cursor: props.cursor } : {}) }}>
      <If when={props.image}>{(image) => <LoadedImage outlined image={image()} radius={8} cursor={props.cursor} box={() => ({ width: props.side, height: props.side })} />}</If>
      <If when={props.busy}>
        <Spinner size={14} />
      </If>
      <If when={props.failed}>
        <Icon name="refresh" size={16} tone="muted" />
      </If>
      <View class="items-center justify-center rounded-full bg-primary px-1" style={{ position: "absolute", right: 2, bottom: 2, minWidth: 16, height: 16, boxShadow: `0 0 0 1.5px ${token("background")}` }}>
        <Text class="text-[11px] font-semibold leading-[14px] text-primary-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {String(props.n)}
        </Text>
      </View>
    </View>
  );
}

export function NoteTile(props: { file: PendingAttachment & { note: NonNullable<PendingAttachment["note"]> } }) {
  const image = () => (props.file.attachmentId ? { attachmentId: props.file.attachmentId, label: props.file.note.body, mime: "image/png" } : null);
  return (
    <View class="h-full flex-row items-center gap-2.5 pl-1.5 pr-3.5" style={{ maxWidth: 220 }}>
      <NoteCrop image={image()} n={props.file.note.n} side={44} busy={props.file.uploading} failed={Boolean(props.file.error)} />
      <View class="min-w-0 shrink">
        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.file.note.body.replace(/\s+/g, " ")}
        </Text>
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {props.file.error ? t("attachments.uploadFailedRetry") : props.file.note.place}
        </Text>
      </View>
    </View>
  );
}

export function SentNotes(props: { notes: readonly SentNote[]; onOpen: (note: SentNote) => void }) {
  return (
    <View testID="sent-notes" class="gap-1.5 py-0.5">
      <Each of={props.notes} key={(note) => note.key}>
        {(note) => (
          <Button
            testID={`sent-note-${note().n}`}
            accessibilityLabel={t("attachments.viewNamed", { label: note().body })}
            onPress={() => props.onOpen(note())}
            onContextMenu={(e) => openImageContextMenu(note(), e)}
            style={{ cursor: INTERACTION_CURSOR.media }}
            class="flex-row items-center gap-2.5 rounded-[8px] px-1.5 py-1 hover:bg-foreground/[0.055]"
          >
            <NoteCrop image={note()} n={note().n} side={36} cursor={INTERACTION_CURSOR.media} />
            <Text class={`shrink ${READING} text-bubble-user-foreground/85`}>{note().body}</Text>
          </Button>
        )}
      </Each>
    </View>
  );
}

export const openPendingNote = (file: PendingAttachment) => (file.note ? void openNote(file.note.id) : undefined);

export function ViewerPicture(props: { image: Extract<Attachment, { kind: "image" }>; room: { width: number; height: number } }) {
  const page = signal<string | null>(null);
  const on = () => annotating() === props.image.attachmentId;
  effect(() => {
    const id = props.image.attachmentId;
    void findNoteTarget(id);
    cleanup(() => {
      if (annotating() === id) annotating.set(null);
    });
  });
  effect(() => {
    const host = hostConfig();
    const { attachmentId, mime } = props.image;
    if (!host || !noteTargetOf(attachmentId)) return;
    let live = true;
    attachmentSource(host, attachmentId, mime).then((uri) => live && page.set(picturePage(uri)), () => {});
    cleanup(() => {
      live = false;
    });
  });
  return (
    <View testID={`viewer-picture-${props.image.attachmentId}`} onPress={on() ? () => {} : undefined} onContextMenu={(e) => openImageContextMenu(props.image, e)}>
      <LoadedImage image={props.image} radius={12} box={(size) => fitImage(size, props.room)} />
      <If when={page()}>
        {(html) => (
          <View style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, borderRadius: 12, overflow: "hidden", pointerEvents: on() ? "auto" : "none" }}>
            <AnnotatedPage testID="viewer-annotate" picture attachmentId={props.image.attachmentId} html={html()} />
          </View>
        )}
      </If>
    </View>
  );
}

export function ViewerAnnotate(props: { attachmentId: string }) {
  const on = () => annotating() === props.attachmentId;
  return (
    <If when={noteTargetOf(props.attachmentId)}>
      <Button
        testID="media-viewer-annotate"
        disabled={!readySurfaces().includes(props.attachmentId)}
        accessibilityLabel={on() ? t("annotate.stop") : t("annotate.start")}
        onPress={() => annotating.set(on() ? null : props.attachmentId)}
        style={VIEWER_CONTROL.style}
        class={`h-9 flex-row items-center gap-1.5 rounded-full px-4 disabled:opacity-40 ${on() ? "bg-white/30" : VIEWER_CONTROL.class}`}
      >
        <Icon name="message" size={15} tone="viewer" />
        <Text class="text-[13px] font-medium text-white">{on() ? t("annotate.done") : t("annotate.start")}</Text>
      </Button>
    </If>
  );
}
