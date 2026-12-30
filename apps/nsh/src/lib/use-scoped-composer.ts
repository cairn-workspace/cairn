import { signal } from "nsh";
import type { RichEditorPastedFiles } from "nsh/base";
import type { PendingAttachment } from "../api/types";
import {
  MAIN_ATTACHMENT_SCOPE,
  pendingAttachmentsFor,
  pickAndUploadFiles,
  pickAndUploadImages,
  uploadDroppedUris,
  uploadPastedFiles,
} from "../store/app-store";

export interface ScopedComposerState {
  scope: () => string;
  attachments: () => PendingAttachment[];
  attachmentsCount: () => number;
  hasReadyAttachments: () => boolean;
  canSend: (draftText: string) => boolean;
  fileDropActive: () => boolean;
  onFileDragEnter: () => void;
  onFileDragLeave: () => void;
  onFileDrop: (event: { uris: readonly string[] }) => void;
  onPasteFiles: (paste: RichEditorPastedFiles) => void;
  pickFiles: () => void;
  pickImages: () => void;
}

export function createScopedComposer(options?: {
  scope?: () => string;
  fileDropSignal?: { (): boolean; set(next: boolean): void };
}): ScopedComposerState {
  const scope = options?.scope ?? (() => MAIN_ATTACHMENT_SCOPE);
  const drop = options?.fileDropSignal ?? signal(false);
  const attachments = () => pendingAttachmentsFor(scope());
  const hasReadyAttachments = () => attachments().some((a) => !a.uploading && !a.error && Boolean(a.token));
  return {
    scope,
    attachments,
    attachmentsCount: () => attachments().length,
    hasReadyAttachments,
    canSend: (draftText: string) => draftText.trim().length > 0 || hasReadyAttachments(),
    fileDropActive: () => drop(),
    onFileDragEnter: () => drop.set(true),
    onFileDragLeave: () => drop.set(false),
    onFileDrop: (event) => {
      drop.set(false);
      void uploadDroppedUris(event.uris, scope());
    },
    onPasteFiles: (paste) => {
      void uploadPastedFiles(paste, scope());
    },
    pickFiles: () => {
      void pickAndUploadFiles(scope());
    },
    pickImages: () => {
      void pickAndUploadImages(scope());
    },
  };
}
