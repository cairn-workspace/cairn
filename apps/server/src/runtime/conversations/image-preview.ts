import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { attachmentExtOf } from '@cairn/shared';
import {
  fliph,
  initSync,
  PhotonImage,
  resize,
  rotate,
  SamplingFilter,
} from '@silvia-odwyer/photon/photon_rs.js';
import { imageSize } from 'image-size';
import { BUNDLED_FORM } from '../../system/bundle-form.js';
import { type ImagePreviewWidth, imagePreviewKeyOf } from './attachment-gc.js';
import { containedAttachmentPath, writeAttachmentFile } from './attachments.js';

const MAX_SOURCE_BYTES = 25 * 1024 * 1024;
export const MAX_SOURCE_PIXELS = 40_000_000;
const SKIP_RESIZE_BYTES = 128 * 1024;
export const PREVIEW_JPEG_QUALITY = 82;
const SUPPORTED_EXTS = ['png', 'jpg', 'jpeg', 'webp'] as const;
const ORIENTATION_ANGLES: Record<number, number> = {
  3: 180,
  4: 180,
  5: 270,
  6: 90,
  7: 90,
  8: 270,
};
let photonReady = false;

export function ensurePhoton(): void {
  if (photonReady) return;
  const wasmPath = BUNDLED_FORM
    ? fileURLToPath(new URL('./photon_rs_bg.wasm', import.meta.url))
    : createRequire(import.meta.url).resolve('@silvia-odwyer/photon/photon_rs_bg.wasm');
  initSync({ module: readFileSync(wasmPath) });
  photonReady = true;
}

export function normalizePreviewWidth(raw: string | undefined): ImagePreviewWidth | null {
  if (!raw) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return parsed <= 480 ? 360 : 960;
}

export function readOrCreateImagePreview(
  attachmentsDir: string,
  row: { id: string; teamId: string; storageKey: string; mimeType: string },
  absPath: string,
  width: ImagePreviewWidth,
): { absPath: string; contentType: 'image/jpeg' } | null {
  if (!(SUPPORTED_EXTS as readonly string[]).includes(attachmentExtOf(row.storageKey))) return null;
  const key = imagePreviewKeyOf(row, width);
  const previewPath = containedAttachmentPath(attachmentsDir, key);
  if (existsSync(previewPath)) {
    return { absPath: previewPath, contentType: 'image/jpeg' };
  }
  try {
    const stat = statSync(absPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_SOURCE_BYTES) return null;
    const bytes = readFileSync(absPath);
    const info = imageSize(bytes);
    if (
      !['jpg', 'png', 'webp'].includes(info.type ?? '') ||
      info.width * info.height > MAX_SOURCE_PIXELS
    ) {
      return null;
    }
    if (info.width <= width && info.type === 'jpg' && bytes.length <= SKIP_RESIZE_BYTES) {
      return null;
    }
    const jpeg = orientedScaledJpeg(bytes, info.orientation, (w) => Math.min(1, width / w));
    writeAttachmentFile(attachmentsDir, key, Buffer.from(jpeg));
    return { absPath: previewPath, contentType: 'image/jpeg' };
  } catch {
    return null;
  }
}

function orientedScaledJpeg(
  bytes: Buffer,
  orientation: number | undefined,
  scaleOf: (width: number, height: number) => number,
): Uint8Array {
  let source: PhotonImage | undefined;
  let oriented: PhotonImage | undefined;
  let scaled: PhotonImage | undefined;
  try {
    ensurePhoton();
    source = PhotonImage.new_from_byteslice(bytes);
    if ([2, 4, 5, 7].includes(orientation ?? 1)) fliph(source);
    const angle = ORIENTATION_ANGLES[orientation ?? 1];
    if (angle !== undefined) oriented = rotate(source, angle);
    const image = oriented ?? source;
    const scale = scaleOf(image.get_width(), image.get_height());
    scaled = resize(
      image,
      Math.max(1, Math.round(image.get_width() * scale)),
      Math.max(1, Math.round(image.get_height() * scale)),
      SamplingFilter.Triangle,
    );
    return scaled.get_bytes_jpeg(PREVIEW_JPEG_QUALITY);
  } finally {
    scaled?.free();
    oriented?.free();
    source?.free();
  }
}

export function downscaleImageToJpeg(bytes: Buffer, maxEdge: number): Buffer | null {
  try {
    if (bytes.length === 0 || bytes.length > MAX_SOURCE_BYTES) return null;
    const info = imageSize(bytes);
    if (
      !['jpg', 'png', 'webp'].includes(info.type ?? '') ||
      info.width * info.height > MAX_SOURCE_PIXELS
    ) {
      return null;
    }
    const jpeg = orientedScaledJpeg(bytes, info.orientation, (w, h) =>
      Math.min(1, maxEdge / Math.max(w, h)),
    );
    return Buffer.from(jpeg);
  } catch {
    return null;
  }
}
