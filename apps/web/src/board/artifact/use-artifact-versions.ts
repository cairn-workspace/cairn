import {
  type ArtifactUserVersion,
  artifactKindOf,
  type DesignPageRecord,
  type DesignVersionRecord,
} from '@cairn/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { api } from '../../api/client.js';
import {
  designBasePath,
  designPagesQuery,
  useDesignPages,
  useDesignVersions,
} from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { fileTextQueryKey } from '../file-data.js';
import { artifactKey } from './artifact-route.js';

export interface ArtifactVersions {
  page: DesignPageRecord | undefined;
  shareOrigin: string | null;
  pagesPending: boolean;
  pagesFailed: boolean;
  retryPages: () => void;
  versions: readonly DesignVersionRecord[];
  shown: DesignVersionRecord | undefined;
  viewingOld: boolean;
  pick: (version: DesignVersionRecord) => void;
  showCurrent: () => void;
}

export function useArtifactVersions(
  todoId: string,
  fileName: string,
  openedVersionId: string | null,
): ArtifactVersions {
  const { live } = useLiveData();
  const pagesQ = useDesignPages(todoId, live);
  const page = pagesQ.data?.pages.find((item) => item.fileName === fileName);
  const versionsQ = useDesignVersions(todoId, fileName, live);
  const [pickedId, setPickedId] = useState<string | null>(openedVersionId);
  const current = page?.current;
  useEffect(() => {
    if (current !== undefined && pickedId === current.id) setPickedId(null);
  }, [current, pickedId]);
  const versions = versionsQ.data ?? (current !== undefined ? [current] : []);
  const shown =
    (pickedId === null ? undefined : versions.find((v) => v.id === pickedId)) ?? current;
  return {
    page,
    shareOrigin: pagesQ.data?.shareOrigin ?? null,
    pagesPending: pagesQ.isPending,
    pagesFailed: pagesQ.isError,
    retryPages: () => void pagesQ.refetch(),
    versions,
    shown,
    viewingOld: shown !== undefined && current !== undefined && shown.id !== current.id,
    pick: (version) => setPickedId(version.id === current?.id ? null : version.id),
    showCurrent: () => setPickedId(null),
  };
}

export function useSaveArtifactVersion(scopeKey: string, fileName: string) {
  const qc = useQueryClient();
  const mutation = useMutation({
    meta: { action: artifactKindOf(fileName) === 'diagram' ? '保存图表' : '保存白板' },
    mutationFn: (body: ArtifactUserVersion) =>
      api.post<DesignVersionRecord>(
        `${designBasePath(scopeKey)}/${encodeURIComponent(fileName)}/versions`,
        body,
      ),
  });
  const landed = (version: DesignVersionRecord, content?: string) => {
    if (content !== undefined) {
      qc.setQueryData(
        [...fileTextQueryKey(artifactKey(version.attachmentId, fileName)), null, null],
        content,
      );
    }
    return qc.invalidateQueries({ queryKey: designPagesQuery(scopeKey).queryKey });
  };
  return { post: mutation.mutateAsync, landed, busy: mutation.isPending };
}
