import { cleanup, createMotion, Easing, effect, Image, keymap, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { attachmentSource } from "../api/cairn-client";
import { fitImage, fitImageRow } from "../lib/image-layout";
import { fileKindLabel, isPageFile, type MessageImage, type ReplyPart, splitMessageAttachments, splitQuote } from "../lib/message-attachments";
import { hostConfig, imageViewer, openImageViewer, openReplyFile } from "../store/app-store";
import { Icon } from "../ui/icons";
import { Skeleton, Spinner } from "../ui/loading";

type Pixels = { width: number; height: number };

function LoadedImage(props: {
  outlined?: boolean;
  image: MessageImage;
  box: (natural: Pixels | null) => Pixels;
  radius: number;
  onNatural?: (size: Pixels) => void;
}) {
  const src = signal<string | null>(null);
  const natural = signal<Pixels | null>(null);
  const failed = signal(false);
  effect(() => {
    const host = hostConfig();
    const image = props.image;
    if (!host) return;
    let live = true;
    attachmentSource(host, image.attachmentId, image.mime)
      .then((uri) => live && src.set(uri))
      .catch(() => live && failed.set(true));
    cleanup(() => {
      live = false;
    });
  });
  const box = () => props.box(natural());
  return (
    <View style={{ width: box().width, height: box().height }}>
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
            natural.set(e.size);
            props.onNatural?.(e.size);
          }}
          onError={() => failed.set(true)}
          style={{ width: box().width, height: box().height, borderRadius: props.radius, objectFit: "cover", opacity: natural() ? 1 : 0 }}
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
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            无法加载 {props.image.label}
          </Text>
        </View>
      </If>
    </View>
  );
}

export function AttachmentImage(props: { image: MessageImage; maxWidth?: number }) {
  return (
    <Button
      testID={`message-image-${props.image.attachmentId}`}
      accessibilityLabel={`查看 ${props.image.label}`}
      onPress={() => openImageViewer([props.image], props.image.attachmentId)}
      class="self-start hover:opacity-90"
    >
      <LoadedImage outlined image={props.image} radius={14} box={(size) => fitImage(size, { width: Math.min(420, props.maxWidth ?? 420), height: 320 })} />
    </Button>
  );
}

function ImageGallery(props: { images: readonly MessageImage[]; maxWidth: number }) {
  const natural = signal<Record<string, Pixels>>({});
  const sizes = () => fitImageRow(props.images.map((image) => natural()[image.attachmentId] ?? null), { width: Math.min(520, props.maxWidth), height: 168, gap: 6 });
  return (
    <View class="flex-row flex-wrap justify-end gap-1.5">
      <Each of={props.images} key={(image) => image.attachmentId}>
        {(image, index) => (
          <Button
            testID={`message-image-${image().attachmentId}`}
            accessibilityLabel={`查看 ${image().label}`}
            onPress={() => openImageViewer(props.images, image().attachmentId)}
            class="hover:opacity-90"
          >
            <LoadedImage
              outlined
              image={image()}
              radius={12}
              box={() => sizes()[index()]!}
              onNatural={(size) => natural.update((all) => ({ ...all, [image().attachmentId]: size }))}
            />
          </Button>
        )}
      </Each>
    </View>
  );
}

export function QuoteBlock(props: { text: string; lines?: number }) {
  return (
    <View testID="quote-block" class="flex-row gap-2.5">
      <View class="w-[2px] shrink-0 rounded-full bg-foreground/[0.18]" />
      <Text class="shrink text-[13.5px] text-muted-foreground leading-[20px]" style={{ numberOfLines: props.lines ?? 4 }}>
        {props.text}
      </Text>
    </View>
  );
}

function FileMark(props: { ext: string; busy: boolean }) {
  return (
    <View class="h-9 w-9 shrink-0 items-center justify-center rounded-[9px] bg-foreground/[0.06]">
      <If when={props.busy}>
        <Spinner size={16} />
      </If>
      <If when={!props.busy}>
        <Icon name={isPageFile(props.ext) ? "globe" : "file"} size={17} tone="fg" />
      </If>
    </View>
  );
}

export function FileCard(props: {
  testID: string;
  label: string;
  ext: string;
  detail?: string;
  onOpen: () => Promise<void>;
}) {
  const opening = signal(false);
  const open = async () => {
    if (opening()) return;
    opening.set(true);
    await props.onOpen();
    opening.set(false);
  };
  return (
    <Button
      testID={props.testID}
      onPress={() => void open()}
      style={{ borderCurve: "continuous" }}
      class={`max-w-[420px] self-start flex-row items-center gap-2.5 rounded-[14px] p-1.5 pr-4 bg-foreground/[0.04] hover:bg-foreground/[0.075] active:bg-foreground/[0.12]`}
    >
      <FileMark ext={props.ext} busy={opening()} />
      <View class="min-w-0 shrink">
        <Text class="text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.label}
        </Text>
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {opening() ? "正在打开…" : (props.detail ?? fileKindLabel(props.ext))}
        </Text>
      </View>
    </Button>
  );
}

export function ReplyFile(props: { part: Extract<ReplyPart, { kind: "file" }> }) {
  return (
    <FileCard
      testID={`reply-file-${props.part.attachmentId}`}
      label={props.part.label}
      ext={props.part.ext}
      onOpen={() => openReplyFile(props.part)}
    />
  );
}

export function UserBubble(props: { text: string }) {
  const parts = () => splitMessageAttachments(props.text);
  const quoted = () => splitQuote(parts().text);
  const width = signal(520);
  const empty = () => parts().images.length === 0 && parts().files.length === 0;
  return (
    <View class="w-full max-w-[76%] items-end gap-1.5" onLayout={(e) => width.set(e.bounds.size.width)}>
      <If when={parts().images.length === 1}>
        <AttachmentImage image={parts().images[0]!} maxWidth={width()} />
      </If>
      <If when={parts().images.length > 1}>
        <ImageGallery images={parts().images} maxWidth={width()} />
      </If>
      <Each of={parts().files} key={(file) => file.key}>
        {(file) => <ReplyFile part={file()} />}
      </Each>
      <If when={parts().text.length > 0 || empty()}>
        <View testID="user-bubble" class="gap-2 rounded-[18px] bg-bubble-user px-3.5 py-2.5" style={{ borderCurve: "continuous" }}>
          <If when={quoted().quote}>{(quote) => <QuoteBlock text={quote()} />}</If>
          <If when={quoted().body.length > 0 || !quoted().quote}>
            <Text class="text-[15px] text-bubble-user-foreground leading-[23px]">{quoted().body || "(空消息)"}</Text>
          </If>
        </View>
      </If>
    </View>
  );
}

export function ImageViewer(props: { width: number; height: number }) {
  const shown = () => imageViewer();
  const image = () => shown()?.images[shown()!.index] ?? null;
  const count = () => shown()?.images.length ?? 0;
  const close = () => imageViewer.set(null);
  const step = (by: number) => imageViewer.update((v) => (v ? { ...v, index: (v.index + by + v.images.length) % v.images.length } : v));
  const motion = createMotion({ initial: { opacity: 1 } });
  effect(() => {
    if (!shown()) return;
    void motion.play({ duration: 120, easing: Easing.out(Easing.cubic), keyframes: { opacity: [0, 1] } });
    cleanup(keymap.bind({ escape: close, left: () => step(-1), right: () => step(1), space: close }, { when: "always", overFocused: true }));
  });
  const arrow = (side: "left" | "right") => (
    <Button
      testID={`image-viewer-${side}`}
      accessibilityLabel={side === "left" ? "上一张" : "下一张"}
      onPress={() => step(side === "left" ? -1 : 1)}
      style={{ position: "absolute", top: props.height / 2 - 20, ...(side === "left" ? { left: 20 } : { right: 20 }) }}
      class="h-10 w-10 items-center justify-center rounded-full bg-white/[0.12] hover:bg-white/[0.2] active:bg-white/[0.28]"
    >
      <Icon name={`chevron-${side}`} size={18} tone="viewer" />
    </Button>
  );
  return (
    <If when={image()}>
      {(current) => (
        <View
          testID="image-viewer"
          class="items-center justify-center bg-viewer"
          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, ...motion.style }}
          onPress={close}
        >
          <Each of={[current()]} key={(it) => it.attachmentId}>
            {(it) => (
              <LoadedImage image={it()} radius={10} box={(size) => fitImage(size, { width: props.width - 144, height: props.height - 128 })} />
            )}
          </Each>
          <If when={count() > 1}>{arrow("left")}</If>
          <If when={count() > 1}>{arrow("right")}</If>
          <Button
            testID="image-viewer-close"
            accessibilityLabel="关闭图片"
            onPress={close}
            style={{ position: "absolute", top: 14, right: 16 }}
            class="h-8 w-8 items-center justify-center rounded-full bg-white/[0.12] hover:bg-white/[0.2] active:bg-white/[0.28]"
          >
            <Icon name="close" size={15} tone="viewer" />
          </Button>
          <Text class="text-[12px] text-white/70" style={{ position: "absolute", bottom: 20, left: 80, right: 80, textAlign: "center", numberOfLines: 1 }}>
            {current().label}
            {count() > 1 ? `　${(shown()?.index ?? 0) + 1} / ${count()}` : ""}
          </Text>
        </View>
      )}
    </If>
  );
}
