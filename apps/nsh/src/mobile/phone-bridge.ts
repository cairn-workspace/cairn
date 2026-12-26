import { Clipboard, Picker } from "nsh";
import { Share } from "nsh-extra";

export const DRAWER_EDGE_ZONE_PX = 24;
export const DRAWER_OPEN_SWIPE_PX = 48;
export const DRAWER_CLOSE_SWIPE_PX = 48;

export type DrawerGestureDecision = "open-drawer" | "close-drawer" | "native-pop" | "ignore";

export interface DrawerGestureSample {
  stackDepth: number;
  drawerOpen: boolean;
  startX: number;
  deltaX: number;
  deltaY: number;
}

export function canArbitrateDrawerEdgeGesture(stackDepth: number, drawerOpen: boolean): boolean {
  return stackDepth === 1 && !drawerOpen;
}

export function decideDrawerEdgeGesture(sample: DrawerGestureSample): DrawerGestureDecision {
  if (sample.stackDepth > 1) return "native-pop";
  const horizontal = Math.abs(sample.deltaX) > Math.abs(sample.deltaY);
  if (!horizontal) return "ignore";
  if (sample.drawerOpen) {
    return sample.deltaX <= -DRAWER_CLOSE_SWIPE_PX ? "close-drawer" : "ignore";
  }
  if (sample.stackDepth === 1 && sample.startX <= DRAWER_EDGE_ZONE_PX && sample.deltaX >= DRAWER_OPEN_SWIPE_PX) {
    return "open-drawer";
  }
  return "ignore";
}

export interface NativeShareRequest {
  title?: string;
  text?: string;
  url?: string;
  files?: string[];
}

export interface NativeBridgeCapabilities {
  share: boolean;
  pickFiles: boolean;
  pickImages: boolean;
  camera: boolean;
}

export interface PickedBridgeItem<TFile = unknown> {
  name?: string;
  status?: string;
  file?: TFile;
}

export interface NativeBridgeAdapters<TFile = unknown> {
  shareShow?: ((request: NativeShareRequest) => Promise<unknown>) | undefined;
  writeClipboard?: ((text: string) => Promise<unknown> | void) | undefined;
  pickFiles?: ((opts: { multiple: boolean; maxSize: number }) => Promise<PickedBridgeItem<TFile>[]>) | undefined;
  pickImages?: ((opts: { multiple: boolean; maxDimension: number }) => Promise<PickedBridgeItem<TFile>[]>) | undefined;
  pickCamera?: (() => Promise<PickedBridgeItem<TFile>[]>) | undefined;
  maxFileBytes?: number;
}

const DEFAULT_MAX_FILE_BYTES = 25 * 1024 * 1024;

function defaultAdapters(): NativeBridgeAdapters {
  const shareShow = typeof Share?.show === "function" ? (req: NativeShareRequest) => Share.show(req) : undefined;
  const writeClipboard =
    typeof Clipboard?.writeText === "function" ? (text: string) => Clipboard.writeText(text) : undefined;
  const pickFiles =
    typeof Picker?.pickFiles === "function"
      ? (opts: { multiple: boolean; maxSize: number }) =>
          Picker.pickFiles(opts) as Promise<PickedBridgeItem[]>
      : undefined;
  const pickImages =
    typeof Picker?.pickImages === "function"
      ? (opts: { multiple: boolean; maxDimension: number }) =>
          Picker.pickImages(opts) as Promise<PickedBridgeItem[]>
      : undefined;
  return { shareShow, writeClipboard, pickFiles, pickImages, maxFileBytes: DEFAULT_MAX_FILE_BYTES };
}

export function probeNativeBridgeCapabilities(
  adapters: NativeBridgeAdapters = defaultAdapters(),
): NativeBridgeCapabilities {
  return {
    share: typeof adapters.shareShow === "function",
    pickFiles: typeof adapters.pickFiles === "function",
    pickImages: typeof adapters.pickImages === "function",
    camera: typeof adapters.pickCamera === "function",
  };
}

export async function shareViaNativeBridge(
  request: NativeShareRequest,
  adapters: NativeBridgeAdapters = defaultAdapters(),
): Promise<{ via: "native-share" | "clipboard-fallback"; ok: boolean }> {
  if (typeof adapters.shareShow === "function") {
    try {
      if (request.files && request.files.length > 0) {
        await adapters.shareShow({
          ...(request.title ? { title: request.title } : {}),
          files: request.files,
        });
        return { via: "native-share", ok: true };
      }
      if (request.url || request.text) {
        await adapters.shareShow({
          ...(request.title ? { title: request.title } : {}),
          ...(request.url ? { url: request.url } : {}),
          ...(request.text ? { text: request.text } : {}),
        });
        return { via: "native-share", ok: true };
      }
    } catch {}
  }
  const fallbackText = request.url ?? request.text ?? request.title ?? "";
  if (fallbackText && typeof adapters.writeClipboard === "function") {
    await adapters.writeClipboard(fallbackText);
    return { via: "clipboard-fallback", ok: true };
  }
  return { via: "clipboard-fallback", ok: false };
}

export type BridgePickKind = "files" | "images" | "camera";

export async function pickAttachmentViaNativeBridge<TFile = unknown>(
  kind: BridgePickKind,
  adapters: NativeBridgeAdapters<TFile> = defaultAdapters() as NativeBridgeAdapters<TFile>,
): Promise<{
  via: "native-camera" | "native-images" | "native-files" | "fallback-files" | "unavailable";
  items: PickedBridgeItem<TFile>[];
}> {
  const maxSize = adapters.maxFileBytes ?? DEFAULT_MAX_FILE_BYTES;
  if (kind === "camera" && typeof adapters.pickCamera === "function") {
    return { via: "native-camera", items: await adapters.pickCamera() };
  }
  if ((kind === "images" || kind === "camera") && typeof adapters.pickImages === "function") {
    try {
      return { via: "native-images", items: await adapters.pickImages({ multiple: true, maxDimension: 2560 }) };
    } catch (err) {
      if (typeof adapters.pickFiles !== "function") throw err;
      return { via: "fallback-files", items: await adapters.pickFiles({ multiple: true, maxSize }) };
    }
  }
  if (typeof adapters.pickFiles === "function") {
    return {
      via: kind === "files" ? "native-files" : "fallback-files",
      items: await adapters.pickFiles({ multiple: true, maxSize }),
    };
  }
  return { via: "unavailable", items: [] };
}
