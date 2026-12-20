import type { ArtifactNoteCreate, ArtifactNoteRecord } from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client.js';

export const artifactNotesKey = (teamId: string | undefined) => ['artifact-notes', teamId] as const;

const notesPath = (teamId: string) => `/api/teams/${encodeURIComponent(teamId)}/artifact-notes`;

const NO_NOTES: ArtifactNoteRecord[] = [];

export function useArtifactNotes(teamId: string | undefined, live: boolean): ArtifactNoteRecord[] {
  const query = useQuery({
    queryKey: artifactNotesKey(teamId),
    queryFn: () => api.get<ArtifactNoteRecord[]>(notesPath(teamId ?? '')),
    enabled: live && teamId !== undefined,
    refetchOnWindowFocus: 'always',
  });
  return query.data ?? NO_NOTES;
}

export function useArtifactNoteActions(teamId: string | undefined) {
  const qc = useQueryClient();
  const key = artifactNotesKey(teamId);
  const create = useMutation({
    meta: { action: '添加批注' },
    mutationFn: (input: ArtifactNoteCreate) =>
      api.post<ArtifactNoteRecord>(notesPath(teamId ?? ''), input),
    onSuccess: (note) => {
      qc.setQueryData<ArtifactNoteRecord[]>(key, (notes) => [...(notes ?? []), note]);
    },
  });
  const remove = useMutation({
    meta: { action: '删除批注' },
    mutationFn: (noteId: string) =>
      api.del<void>(`${notesPath(teamId ?? '')}/${encodeURIComponent(noteId)}`),
    onMutate: (noteId) => {
      qc.setQueryData<ArtifactNoteRecord[]>(key, (notes) =>
        notes?.filter((note) => note.id !== noteId),
      );
    },
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });
  return { create: create.mutateAsync, remove: remove.mutate };
}
