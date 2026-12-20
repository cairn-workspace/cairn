import {
  type ComposioApps,
  type MachineAccountsCapabilities,
  machineAccountsCapabilitiesSchema,
  OWNER_PASSWORD_SETTING_PATH,
  type OwnerPasswordState,
} from '@cairn/shared';
import { ApiError, api } from './client.js';
import { rpcClient, unwrapRpc } from './rpc.js';

export const REMOTE_POLL_MS = 10_000;
export const DEVICES_POLL_MS = 3_000;
export const IM_POLL_MS = 5_000;
export const SETTINGS_STALE_MS = 60_000;

export const serverAccountsKey = (teamId: string) => ['server-accounts', teamId] as const;

export const serverAccountsQuery = (teamId: string | undefined) => ({
  queryKey: serverAccountsKey(teamId ?? ''),
  queryFn: async (): Promise<MachineAccountsCapabilities | null> => {
    try {
      const body = await api.get<{ accounts?: unknown }>(
        `/api/teams/${teamId ?? ''}/machines/server/accounts`,
      );
      return machineAccountsCapabilitiesSchema.safeParse(body?.accounts).data ?? null;
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) return null;
      throw error;
    }
  },
  staleTime: SETTINGS_STALE_MS,
});

export const secretsQuery = (teamId: string | undefined) => ({
  queryKey: ['secrets', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id'].secrets.$get({ param: { id: teamId ?? '' } })),
  staleTime: SETTINGS_STALE_MS,
});

export const mcpConnectorsQuery = (teamId: string | undefined) => ({
  queryKey: ['mcpConnectors', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id']['mcp-connectors'].$get({ param: { id: teamId ?? '' } })),
  staleTime: SETTINGS_STALE_MS,
});

export const localMcpQuery = (teamId: string | undefined) => ({
  queryKey: ['localMcp', teamId] as const,
  queryFn: () =>
    unwrapRpc(
      rpcClient.api.teams[':id']['mcp-connectors'].local.$get({ param: { id: teamId ?? '' } }),
    ),
  staleTime: SETTINGS_STALE_MS,
});

export const githubConnectorQuery = (teamId: string | undefined) => ({
  queryKey: ['githubConnector', teamId] as const,
  queryFn: () =>
    unwrapRpc(
      rpcClient.api.teams[':id']['mcp-connectors'].github.$get({ param: { id: teamId ?? '' } }),
    ),
  staleTime: SETTINGS_STALE_MS,
});

export const composioAppsQuery = (teamId: string | undefined) => ({
  queryKey: ['composioApps', teamId] as const,
  queryFn: () => api.get<ComposioApps>(`/api/teams/${teamId}/mcp-connectors/composio`),
  staleTime: SETTINGS_STALE_MS,
});

export const ownerPasswordStateQuery = () => ({
  queryKey: ['ownerPasswordState'] as const,
  queryFn: () => api.get<OwnerPasswordState>(OWNER_PASSWORD_SETTING_PATH),
  staleTime: SETTINGS_STALE_MS,
  retry: false,
});

export const clerkAuthConfigQuery = () => ({
  queryKey: ['clerkAuthConfig'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.auth.clerk.config.$get()),
  staleTime: SETTINGS_STALE_MS,
  retry: false,
});

export const remoteRoutesQuery = () => ({
  queryKey: ['remoteRoutes'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.remote.routes.$get()),
  staleTime: REMOTE_POLL_MS,
  retry: false,
});

export const remoteDevicesQuery = () => ({
  queryKey: ['remoteDevices'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.remote.devices.$get()),
  staleTime: REMOTE_POLL_MS,
  retry: false,
});

export const pairingGrantsQuery = () => ({
  queryKey: ['pairingGrants'] as const,
  queryFn: () => unwrapRpc(rpcClient.api.remote.pairing.$get()),
  staleTime: REMOTE_POLL_MS,
  retry: false,
});

export const imConnectionsQuery = (teamId: string | undefined) => ({
  queryKey: ['imConnections', teamId] as const,
  queryFn: () =>
    unwrapRpc(rpcClient.api.teams[':id'].im.connections.$get({ param: { id: teamId ?? '' } })),
  staleTime: IM_POLL_MS,
});

export const imPairingRequestsQuery = (teamId: string | undefined) => ({
  queryKey: ['imPairingRequests', teamId] as const,
  queryFn: () =>
    unwrapRpc(
      rpcClient.api.teams[':id'].im['pairing-requests'].$get({ param: { id: teamId ?? '' } }),
    ),
  staleTime: IM_POLL_MS,
});
