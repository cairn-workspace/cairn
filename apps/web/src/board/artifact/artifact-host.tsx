import { type ArtifactOfAttachment, artifactScopeOf } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { type ReactNode, Suspense, useCallback, useEffect, useState } from 'react';
import { useLocation } from 'react-router';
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
  const { pathname, search } = useLocation();
  const routeKey = `${pathname}${search}`;
  const [mediaState, setMediaState] = useState<{ gallery: MediaGallery; routeKey: string } | null>(
    null,
  );
  const [mediaMounted, setMediaMounted] = useState(false);
  const media = mediaState !== null && mediaState.routeKey === routeKey ? mediaState.gallery : null;
  useEffect(() => {
    if (mediaState !== null && mediaState.routeKey !== routeKey) setMediaState(null);
  }, [mediaState, routeKey]);
  const closeMedia = useCallback(() => setMediaState(null), []);
  const selectMedia = useCallback(
    (index: number) =>
      setMediaState((current) => {
        if (current === null || index < 0 || index >= current.gallery.items.length) return current;
        return { ...current, gallery: { ...current.gallery, index } };
      }),
    [],
  );
  const openFile = useCallback<OpenFile>(
    (target, fromThreadId = null, gallery, options) => {
      if (mediaKindOf(target) !== null) {
        setMediaMounted(true);
        setMediaState({ gallery: normalizeMediaGallery(gallery, target), routeKey });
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
    [live, qc, open, tabs, routeKey],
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
