import type {
  PatchRoutingRuleBody,
  PatchWorkPolicyBody,
  PolicyUse,
  RouteUse,
  RoutingRuleRecord,
  RuleFix,
  TeamRoutingSettings,
  WorkPolicyRecord,
} from '@cairn/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from './client.js';

export const ROUTING_SETTINGS_KEY = 'routing-settings';

export function routingRuleInvalidateKeys(teamId: string): ReadonlyArray<readonly unknown[]> {
  return [
    [ROUTING_SETTINGS_KEY, teamId],
    ['chief', teamId],
    ['chiefThreads', teamId],
  ];
}

export const routingSettingsQuery = (teamId: string | undefined) => ({
  queryKey: [ROUTING_SETTINGS_KEY, teamId] as const,
  queryFn: () => api.get<TeamRoutingSettings>(`/api/teams/${teamId}/routing-settings`),
  staleTime: 60_000,
});

export function useRoutingSettings(teamId: string | undefined, live: boolean) {
  return useQuery({
    ...routingSettingsQuery(teamId),
    enabled: live && teamId !== undefined,
  });
}

export function useRoutingSettingsMutations(teamId: string | undefined) {
  const client = useQueryClient();
  const key = [ROUTING_SETTINGS_KEY, teamId] as const;
  const invalidate = () => client.invalidateQueries({ queryKey: key });
  return {
    patchRule: useMutation({
      meta: { action: '保存模型规则' },
      mutationFn: ({ use, body }: { use: RouteUse; body: PatchRoutingRuleBody }) =>
        api.patch<RoutingRuleRecord>(`/api/teams/${teamId}/routing-rules/${use}`, body),
      onSuccess: () => {
        if (teamId === undefined) {
          void invalidate();
          return;
        }
        for (const queryKey of routingRuleInvalidateKeys(teamId)) {
          void client.invalidateQueries({ queryKey });
        }
      },
    }),
    fixRule: useMutation({
      meta: { action: '修复模型规则' },
      mutationFn: ({ use, fix }: { use: RouteUse; fix: RuleFix }) =>
        api.patch<RoutingRuleRecord>(`/api/teams/${teamId}/routing-rules/${use}`, fix),
      onSettled: () => {
        if (teamId === undefined) return;
        for (const queryKey of routingRuleInvalidateKeys(teamId)) {
          void client.invalidateQueries({ queryKey });
        }
      },
    }),
    patchPolicy: useMutation({
      meta: { action: '保存工作方式' },
      mutationFn: ({ use, body }: { use: PolicyUse; body: PatchWorkPolicyBody }) =>
        api.patch<WorkPolicyRecord>(`/api/teams/${teamId}/work-policies/${use}`, body),
      onSuccess: () => invalidate(),
    }),
  };
}
