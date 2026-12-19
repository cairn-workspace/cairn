import { type ArtifactOfAttachment, artifactScopeOf } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, Suspense, useCallback, useState } from 'react';
import { artifactOfQuery } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { retryableLazy } from '../../components/subtree-error-boundary.js';
import { attachmentIdFromKey } from '../../detail/attachment-chip.js';
import {
  isStoredAttachmentKey,
  type MediaGallery,
  mediaKindOf,
  normalizeMediaGallery,
  type OpenFile,
  OpenFileContext,
} from '../file-pane.js';
import { useArtifactPanel } from './artifact-route.js';

const LazyMediaLightbox = retryableLazy(
  () => import('./viewers/media-lightbox.js').then((m) => ({ default: m.MediaLightbox })),
  { warmup: false },
);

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
  const [media, setMedia] = useState<MediaGallery | null>(null);
  const [mediaMounted, setMediaMounted] = useState(false);
  const closeMedia = useCallback(() => setMedia(null), []);
  const selectMedia = useCallback(
    (index: number) =>
      setMedia((current) => {
        if (current === null || index < 0 || index >= current.items.length) return current;
        return { ...current, index };
      }),
    [],
  );
  const openFile = useCallback<OpenFile>(
    (target, fromThreadId = null, gallery, options) => {
      if (mediaKindOf(target) !== null) {
        setMediaMounted(true);
        setMedia(normalizeMediaGallery(gallery, target));
        return;
      }
      if (!live || !isStoredAttachmentKey(target.key)) {
        open(target, null, fromThreadId, options);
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
          open(target, twin?.key ?? null, fromThreadId, options);
        },
        () => open(target, null, fromThreadId, options),
      );
    },
    [live, qc, open, tabs],
  );
  return (
    <OpenFileContext.Provider value={openFile}>
      {children}
      {mediaMounted && (
        <Suspense fallback={null}>
          <LazyMediaLightbox gallery={media} onSelect={selectMedia} onClose={closeMedia} />
        </Suspense>
      )}
    </OpenFileContext.Provider>
  );
}
