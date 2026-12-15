import { type ArtifactOfAttachment, artifactScopeOf } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, useCallback, useState } from 'react';
import { artifactOfQuery } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { attachmentIdFromKey } from '../../detail/attachment-chip.js';
import {
  type FileTarget,
  isStoredAttachmentKey,
  mediaKindOf,
  type OpenFile,
  OpenFileContext,
} from '../file-pane.js';
import { useArtifactPanel } from './artifact-route.js';
import { MediaLightbox } from './viewers/media-lightbox.js';

function sameArtifact(a: ArtifactOfAttachment | null | undefined, b: ArtifactOfAttachment | null) {
  return (
    a != null &&
    b !== null &&
    artifactScopeOf(a) === artifactScopeOf(b) &&
    a.fileName === b.fileName
  );
}

export function ArtifactHost({ children }: { children: ReactNode }) {
  const { live } = useLiveData();
  const qc = useQueryClient();
  const { open, tabs } = useArtifactPanel();
  const [media, setMedia] = useState<FileTarget | null>(null);
  const closeMedia = useCallback(() => setMedia(null), []);
  const openFile = useCallback<OpenFile>(
    (target, fromThreadId = null) => {
      if (mediaKindOf(target) !== null) {
        setMedia(target);
        return;
      }
      if (!live || !isStoredAttachmentKey(target.key)) {
        open(target, null, fromThreadId);
        return;
      }
      void qc.fetchQuery(artifactOfQuery(attachmentIdFromKey(target.key))).then(
        (artifact) => {
          const twin = tabs.find(
            (tab) =>
              tab.key !== target.key &&
              sameArtifact(
                qc.getQueryData(artifactOfQuery(attachmentIdFromKey(tab.key)).queryKey),
                artifact,
              ),
          );
          open(target, twin?.key ?? null, fromThreadId);
        },
        () => open(target, null, fromThreadId),
      );
    },
    [live, qc, open, tabs],
  );
  return (
    <OpenFileContext.Provider value={openFile}>
      {children}
      <MediaLightbox target={media} onClose={closeMedia} />
    </OpenFileContext.Provider>
  );
}
