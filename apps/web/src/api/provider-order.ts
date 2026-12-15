import { useMutation, useQueryClient } from '@tanstack/react-query';
import { rpcClient, unwrapRpc } from './rpc.js';

type ProvidersOrderEnvelope = {
  order: string[] | null;
};

export function useSaveProviderOrder(teamId: string | undefined) {
  const qc = useQueryClient();
  return useMutation({
    mutationKey: ['provider-order', teamId],
    meta: { action: '保存服务商顺序' },
    mutationFn: (order: string[]) =>
      unwrapRpc(
        rpcClient.api.teams[':id']['provider-order'].$put({
          param: { id: teamId ?? '' },
          json: { order },
        }),
      ),
    onMutate: (order) => {
      const previous = qc.getQueryData<ProvidersOrderEnvelope>(['providers', teamId]);
      qc.setQueryData<ProvidersOrderEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined ? envelope : { ...envelope, order },
      );
      void qc.cancelQueries({ queryKey: ['providers', teamId] });
      return { previous };
    },
    onSuccess: (saved) => {
      qc.setQueryData<ProvidersOrderEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined ? envelope : { ...envelope, order: saved.order },
      );
    },
    onError: (_error, _order, context) => {
      qc.setQueryData<ProvidersOrderEnvelope>(['providers', teamId], (envelope) =>
        envelope === undefined
          ? envelope
          : { ...envelope, order: context?.previous?.order ?? null },
      );
    },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: ['provider-order', teamId] }) <= 1)
        void qc.invalidateQueries({ queryKey: ['providers', teamId] });
      void qc.invalidateQueries({ queryKey: ['model-sources', teamId] });
    },
  });
}
