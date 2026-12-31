import { cleanup, computed, effect, Image, linkedSignal, Text, View } from "nsh";
import { attachmentSource, getCachedAttachmentSource } from "../api/cairn-client";
import { t } from "../i18n";
import { LOCAL_IMAGE, localImageSrc, type MessageImage } from "../lib/message-attachments";
import { hostConfig } from "../store/app-store";
import { Icon } from "./icons";
import { Skeleton } from "./loading";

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
