import { extractSystemReminder } from '../contracts/coordinator-responsiveness.js';
import type { DeliveredImage } from './agent-backend.js';

export const IMAGE_REQUEST_TIMEOUT_MS = 90_000;
export const IMAGE_OMITTED_NOTE = 'screenshot omitted: this model did not accept images';
export const NOT_AN_IMAGE_FAILURE =
  /\b(401|403|429)\b|unauthori[sz]ed|forbidden|rate.?limit|quota/i;

export interface PiImageContent {
  type: 'image';
  data: string;
  mimeType: string;
}

export function toPiImages(images: readonly DeliveredImage[]): PiImageContent[] {
  return images.map((img) => ({ type: 'image' as const, data: img.data, mimeType: img.mimeType }));
}

export function ensureModelImageInput(model: { input: ('text' | 'image')[] }): void {
  if (model.input.includes('image')) return;
  model.input = [...model.input, 'image'];
}

export function contextHasImages(
  messages: readonly { role: string; content?: unknown }[],
): boolean {
  return messages.some(
    (message) =>
      message.role !== 'assistant' &&
      Array.isArray(message.content) &&
      message.content.some(
        (block) =>
          block !== null &&
          typeof block === 'object' &&
          (block as { type?: unknown }).type === 'image',
      ),
  );
}

export function replaceContextImages<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  note = IMAGE_OMITTED_NOTE,
): T[] {
  return messages.map((message) => {
    if (message.role === 'assistant' || !Array.isArray(message.content)) return message;
    return {
      ...message,
      content: message.content.map((block) =>
        block !== null &&
        typeof block === 'object' &&
        (block as { type?: unknown }).type === 'image'
          ? { type: 'text' as const, text: note }
          : block,
      ),
    };
  });
}

export function boundRequestImages<T extends { role: string; content: unknown }>(
  messages: readonly T[],
  opts: {
    allowedMimeTypes: ReadonlySet<string>;
    maxBytes: number;
    maxImages: number;
    omittedText: string;
  },
): T[] {
  let bytesLeft = opts.maxBytes;
  let imagesLeft = opts.maxImages;
  return messages
    .toReversed()
    .map((message): T => {
      if (message.role !== 'user' && message.role !== 'toolResult') return message;
      if (!Array.isArray(message.content)) return message;
      const content = message.content
        .toReversed()
        .map((block) => {
          if (
            block === null ||
            typeof block !== 'object' ||
            (block as { type?: unknown }).type !== 'image'
          ) {
            return block;
          }
          const img = block as { mimeType?: unknown; data?: unknown };
          const mime = typeof img.mimeType === 'string' ? img.mimeType : '';
          const dataLen = typeof img.data === 'string' ? img.data.length : 0;
          if (!opts.allowedMimeTypes.has(mime) || dataLen > bytesLeft || imagesLeft === 0) {
            return { type: 'text' as const, text: opts.omittedText };
          }
          bytesLeft -= dataLen;
          imagesLeft -= 1;
          return block;
        })
        .reverse();
      return { ...message, content };
    })
    .reverse();
}

export interface ParsedImageToolPayload {
  id?: string;
  fileName?: string;
  mimeType: string;
  sizeBytes?: number;
  content: string;
  attachmentToken?: string;
  reminder: string | null;
}

export function parseImageToolPayload(
  text: string,
  options?: {
    extractReminder?: boolean;
    allowedMimeTypes?: readonly string[] | ReadonlySet<string>;
  },
): ParsedImageToolPayload | null {
  const { body, reminder } =
    options?.extractReminder === true
      ? extractSystemReminder(text)
      : { body: text, reminder: null };
  let raw: {
    id?: unknown;
    fileName?: unknown;
    mimeType?: unknown;
    sizeBytes?: unknown;
    encoding?: unknown;
    content?: unknown;
    attachmentToken?: unknown;
  };
  try {
    raw = JSON.parse(body) as typeof raw;
  } catch {
    return null;
  }
  if (raw === null || typeof raw !== 'object') return null;
  if (
    typeof raw.mimeType !== 'string' ||
    raw.encoding !== 'base64' ||
    typeof raw.content !== 'string'
  ) {
    return null;
  }
  const allowed = options?.allowedMimeTypes;
  if (allowed !== undefined) {
    const ok =
      allowed instanceof Set ? allowed.has(raw.mimeType) : [...allowed].includes(raw.mimeType);
    if (!ok) return null;
  } else if (!raw.mimeType.startsWith('image/')) {
    return null;
  }
  return {
    ...(typeof raw.id === 'string' ? { id: raw.id } : {}),
    ...(typeof raw.fileName === 'string' ? { fileName: raw.fileName } : {}),
    mimeType: raw.mimeType,
    ...(typeof raw.sizeBytes === 'number' ? { sizeBytes: raw.sizeBytes } : {}),
    content: raw.content,
    ...(typeof raw.attachmentToken === 'string' ? { attachmentToken: raw.attachmentToken } : {}),
    reminder,
  };
}
