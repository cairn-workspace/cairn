import type { AcpAgentSpec, ManagedUpdateRuntime } from '@cairn/shared';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { api } from './client.js';
import { INSTANCE_QUERY_KEY } from './hooks.js';

export function useInstallManagedRuntime(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({
      runtime,
      machineId,
    }: {
      runtime: ManagedUpdateRuntime;
      machineId?: string;
    }) => {
      if (!teamId) throw new Error('teamId is required');
      return api.post<{ ok: true; machines: string[] }>(
        `/api/teams/${teamId}/providers/runtimes/${encodeURIComponent(runtime)}/update`,
        machineId !== undefined ? { machineId } : {},
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INSTANCE_QUERY_KEY });
    },
  });
}

export function useAddAcpAgent(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ machineId, agent }: { machineId: string; agent: AcpAgentSpec }) => {
      if (!teamId) throw new Error('teamId is required');
      return api.post<{ ok: true; machineId: string; agent: AcpAgentSpec }>(
        `/api/teams/${teamId}/machines/${encodeURIComponent(machineId)}/acp/agents`,
        agent,
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INSTANCE_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export function useRemoveAcpAgent(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ machineId, agentId }: { machineId: string; agentId: string }) => {
      if (!teamId) throw new Error('teamId is required');
      return api.del<{ ok: true; machineId: string; agentId: string }>(
        `/api/teams/${teamId}/machines/${encodeURIComponent(machineId)}/acp/agents/${encodeURIComponent(agentId)}`,
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INSTANCE_QUERY_KEY });
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}

export function useAlignMachineRuntimes(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async ({ machineId }: { machineId: string }) => {
      if (!teamId) throw new Error('teamId is required');
      return api.post<{ ok: true; machineId: string }>(
        `/api/teams/${teamId}/machines/${encodeURIComponent(machineId)}/align`,
        {},
      );
    },
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: INSTANCE_QUERY_KEY });
    },
  });
}
