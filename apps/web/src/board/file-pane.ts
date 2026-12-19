import { createContext } from 'react';
import { isWorkspaceFileKey } from '../api/workspace-file.js';
import { attachmentIdFromKey } from '../detail/attachment-chip.js';
import { isInlineArtifactKey } from './artifact/inline-artifact.js';
import { kindFor } from './artifact/viewers/file-kind.js';

export const ARTIFACT_PARAM = 'artifact';
export const ARTIFACT_NAME_PARAM = 'artifactName';

export interface FileTarget {
  name: string;
  key: string;
}

export interface MediaGallery {
  readonly items: readonly FileTarget[];
  readonly index: number;
}

export interface OpenFileOptions {
  readonly maximize?: boolean;
}

export type OpenFile = (
  target: FileTarget,
  fromThreadId?: string | null,
  gallery?: MediaGallery,
  options?: OpenFileOptions,
) => void;

export const OpenFileContext = createContext<OpenFile | undefined>(undefined);

export type MediaKind = 'image' | 'video' | 'audio';

/** An image, video or audio file opens in place in the media lightbox; every other file opens in the file panel. */
export function mediaKindOf(target: FileTarget): MediaKind | null {
  const keyKind = kindFor(target.key);
  const kind = keyKind === 'binary' ? kindFor(target.name) : keyKind;
  if (kind === 'image' || kind === 'svg') return 'image';
  return kind === 'video' || kind === 'audio' ? kind : null;
}

export function normalizeMediaGallery(
  gallery: MediaGallery | undefined,
  target: FileTarget,
): MediaGallery {
  if (gallery === undefined) {
    return { items: [{ name: target.name, key: target.key }], index: 0 };
  }
  const mediaItems: FileTarget[] = [];
  let targetIndex = -1;
  for (let i = 0; i < gallery.items.length; i += 1) {
    const item = gallery.items[i];
    if (item === undefined || mediaKindOf(item) === null) continue;
    if (i === gallery.index) targetIndex = mediaItems.length;
    mediaItems.push({ name: item.name, key: item.key });
  }
  if (mediaItems.length === 0) {
    return { items: [{ name: target.name, key: target.key }], index: 0 };
  }
  const index =
    targetIndex >= 0 ? targetIndex : Math.max(0, Math.min(mediaItems.length - 1, gallery.index));
  return { items: mediaItems, index };
}

/** Inline documents and runner files are no stored attachment, so they have no artifact record to look up. */
export function isStoredAttachmentKey(key: string): boolean {
  return !isInlineArtifactKey(key) && !isWorkspaceFileKey(key);
}

export function attachmentUrl(key: string): string {
  return `/api/attachments/${encodeURIComponent(attachmentIdFromKey(key))}`;
}

export function downloadFile(href: string, name: string): void {
  const anchor = document.createElement('a');
  anchor.href = href;
  anchor.download = name;
  anchor.rel = 'noopener';
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
}
