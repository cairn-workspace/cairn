import { useQuery } from '@tanstack/react-query';
import { rpcClient, unwrapRpc } from './rpc.js';

export const useMemories = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memories', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].memories.$get({
          param: { id: teamId ?? '' },
          query: {},
        }),
      ),
    enabled: enabled && teamId !== undefined,
    staleTime: 60_000,
  });

export const useMemoryCorrections = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-corrections', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].chief['memory-corrections'].$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
    staleTime: 60_000,
  });

export const useCurrentMemoryEdit = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['memory-edit', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id']['memory-edits'].current.$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
    refetchInterval: (query) => (query.state.data?.status === 'working' ? 1000 : false),
  });

export const useProjectRepoInstructions = (projectId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['project-repo-instructions', projectId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.projects[':id']['repo-instructions'].$get({
          param: { id: projectId ?? '' },
        }),
      ).then((r) => r.files),
    enabled: enabled && projectId !== undefined,
    staleTime: 30_000,
  });

export const useChiefMemoryUsage = (teamId: string | undefined, enabled: boolean) =>
  useQuery({
    queryKey: ['chief-memory-usage', teamId],
    queryFn: () =>
      unwrapRpc(
        rpcClient.api.teams[':id'].chief['memory-usage'].$get({
          param: { id: teamId ?? '' },
        }),
      ),
    enabled: enabled && teamId !== undefined,
    staleTime: 60_000,
  });
