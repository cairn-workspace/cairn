import { setImmediate as nextTurn } from 'node:timers/promises';
import { PhotonImage, resize, SamplingFilter } from '@silvia-odwyer/photon/photon_rs.js';
import { imageSize } from 'image-size';
import { ensurePhoton, MAX_SOURCE_PIXELS, PREVIEW_JPEG_QUALITY } from './image-preview.js';

export const REPORT_IMAGE_MAX_WIDTH = 1600;
const EMBEDDED_IMAGE_RE = /data:image\/(?:png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})/g;

function hasTransparency(image: PhotonImage): boolean {
  const pixels = image.get_raw_pixels();
  for (let i = 3; i < pixels.length; i += 4) if (pixels[i] !== 255) return true;
  return false;
}

/** JPEG has no transparency, so a window with round corners becomes a lossless WebP. */
function smallerImage(base64: string): string | null {
  let source: PhotonImage | undefined;
  let scaled: PhotonImage | undefined;
  try {
    const bytes = Buffer.from(base64, 'base64');
    const info = imageSize(bytes);
    if (info.width <= REPORT_IMAGE_MAX_WIDTH) return null;
    if (info.width * info.height > MAX_SOURCE_PIXELS || (info.orientation ?? 1) > 1) return null;
    ensurePhoton();
    source = PhotonImage.new_from_byteslice(bytes);
    const height = Math.max(1, Math.round((info.height * REPORT_IMAGE_MAX_WIDTH) / info.width));
    scaled = resize(source, REPORT_IMAGE_MAX_WIDTH, height, SamplingFilter.Triangle);
    const [mime, out] = hasTransparency(source)
      ? ['image/webp', scaled.get_bytes_webp()]
      : ['image/jpeg', scaled.get_bytes_jpeg(PREVIEW_JPEG_QUALITY)];
    return out.length < bytes.length
      ? `data:${mime};base64,${Buffer.from(out).toString('base64')}`
      : null;
  } catch {
    return null;
  } finally {
    scaled?.free();
    source?.free();
  }
}

/** Scales the pictures inside a report; other requests are served between two pictures. */
export async function shrinkReportImages(contentBase64: string): Promise<string> {
  const html = Buffer.from(contentBase64, 'base64').toString('latin1');
  const parts: string[] = [];
  let kept = 0;
  for (const match of html.matchAll(EMBEDDED_IMAGE_RE)) {
    await nextTurn();
    const smaller = smallerImage(match[1] ?? '');
    if (smaller === null) continue;
    parts.push(html.slice(kept, match.index), smaller);
    kept = match.index + match[0].length;
  }
  if (parts.length === 0) return contentBase64;
  parts.push(html.slice(kept));
  return Buffer.from(parts.join(''), 'latin1').toString('base64');
}
