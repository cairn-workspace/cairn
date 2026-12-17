import type {
  ResolveGlobalInstructionsConflictBody,
  TeamGlobalInstructionsRecord,
} from '@cairn/shared';
import { type QueryClient, useMutation } from '@tanstack/react-query';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { api } from './client.js';

export const globalInstructionsQueryKey = (teamId: string | undefined) =>
  ['global-instructions', teamId] as const;

export function useGlobalInstructionsMutations(teamId: string | undefined, qc: QueryClient) {
  return {
    updateGlobalInstructions: useMutation({
      meta: { action: '保存全局指令' },
      mutationFn: (content: string) =>
        api.put<TeamGlobalInstructionsRecord>(`/api/teams/${teamId}/global-instructions`, {
          content,
        }),
      onSuccess: (record) => {
        qc.setQueryData<TeamGlobalInstructionsRecord>(globalInstructionsQueryKey(teamId), record);
      },
      onError: markErrorSurfaced,
    }),
    resolveGlobalInstructionsConflict: useMutation({
      meta: { action: '解决全局指令冲突' },
      mutationFn: (body: ResolveGlobalInstructionsConflictBody) =>
        api.post<TeamGlobalInstructionsRecord>(
          `/api/teams/${teamId}/global-instructions/resolve`,
          body,
        ),
      onSuccess: (record) => {
        qc.setQueryData<TeamGlobalInstructionsRecord>(globalInstructionsQueryKey(teamId), record);
      },
      onError: markErrorSurfaced,
    }),
    cleanBrokenSymlinks: useMutation({
      meta: { action: '清理失效软链' },
      mutationFn: ({ machineId }: { machineId: string }) =>
        api.post<{ ok: boolean }>(
          `/api/teams/${teamId}/machines/${machineId}/clean-broken-symlinks`,
          {},
        ),
      onSuccess: () => {
        void qc.invalidateQueries({ queryKey: ['machines', teamId] });
      },
      onError: markErrorSurfaced,
    }),
  };
}
