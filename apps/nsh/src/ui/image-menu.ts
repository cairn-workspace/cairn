import { readFile } from "fs/promises";
import { Clipboard, type ContextMenuEvent } from "nsh";
import { attachmentSource } from "../api/cairn-client";
import { t } from "../i18n";
import { LOCAL_IMAGE, type MessageImage } from "../lib/message-attachments";
import { hostConfig, openNativeMenu, showToast } from "../store/app-store";

export type CopyableImage = Pick<MessageImage, "attachmentId" | "mime"> | { dataUri: string };

export async function resolveImageDataUri(image: CopyableImage): Promise<string> {
  if ("dataUri" in image) return image.dataUri;
  if (image.attachmentId.startsWith(LOCAL_IMAGE)) {
    const path = image.attachmentId.slice(LOCAL_IMAGE.length);
    const bytes = await readFile(path);
    const mime = image.mime || "image/png";
    return `data:${mime};base64,${Buffer.from(bytes).toString("base64")}`;
  }
  const host = hostConfig();
  if (!host) throw new Error("Not connected to host");
  return attachmentSource(host, image.attachmentId, image.mime);
}

export async function copyImageToClipboard(image: CopyableImage): Promise<void> {
  try {
    const dataUri = await resolveImageDataUri(image);
    await Clipboard.writeImage(dataUri);
    showToast(t("convParts.copied"));
  } catch (err) {
    showToast(t("usage.shareCopyFailed", { message: err instanceof Error ? err.message : String(err) }));
  }
}

export function openImageContextMenu(
  image: CopyableImage,
  e?: Pick<ContextMenuEvent, "pagePosition">,
): void {
  openNativeMenu(
    [
      {
        label: t("usage.copyImage"),
        symbol: "doc.on.doc",
        onSelect: () => void copyImageToClipboard(image),
      },
    ],
    e?.pagePosition ?? { x: 0, y: 0 },
  );
}
