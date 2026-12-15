import { useMutation, useQueryClient } from '@tanstack/react-query';
import { rpcClient, unwrapRpc } from './rpc.js';

export function usePatchSkillState(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({
      skillId,
      ...json
    }: {
      skillId: string;
      enabled?: boolean;
      machineIds?: string[] | null;
    }) =>
      unwrapRpc(
        rpcClient.api.teams[':id'].skills[':sid'].state.$patch({
          param: { id: teamId ?? '', sid: skillId },
          json,
        }),
      ),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['skills', teamId] });
      void qc.invalidateQueries({ queryKey: ['bootstrap'] });
    },
  });
}
