import {
  type AccountLoginPayload,
  type AccountSwitchRunningSessionsMode,
  type AccountVendor,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
  type MachineRecord,
  type MachineVendorAccounts,
  machineAccountsCapabilitiesSchema,
  oarSessionSchema,
  type TeamRecord,
} from '@cairn/shared';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { ApiError, api } from './client.js';
import { INSTANCE_QUERY_KEY, type InstanceEnvelope, useInstance, useMachines } from './hooks.js';
import { useLiveData } from './provider.js';
import { ACCOUNT_LOGIN_KEY } from './team-stream-cache.js';

export { ACCOUNT_LOGIN_KEY };

/** A task still on the previous account after a switch (s119 `listRunningVendorSessions`). */
export interface AccountRunningSession {
  sessionId: string;
  title: string;
  /** False only for `warm_idle`: an idle task restarts without losing a turn. */
  busy: boolean;
  movable: boolean;
  reason?: string;
}

/** `PUT …/accounts/:vendor/active`; under the team's `restart` policy the server has already moved the movable ones. */
export interface SetActiveAccountResponse {
  ok: true;
  runningSessions: AccountRunningSession[];
}

/** `POST …/accounts/:vendor/login` (s123): with `accountId`, signs that account in again in its own dir. */
export interface StartAccountLoginBody {
  label?: string;
  accountId?: string;
}

/** A runner that reports its accounts (`capabilities.accounts`), or the server, where the Coordinator signs in (s127). */
export interface AccountHost {
  id: string;
  name: string;
  kind: MachineRecord['kind'];
  online: boolean;
  lastSeenAt: number | null;
  capabilities?: MachineRecord['capabilities'];
  accounts: MachineAccountsCapabilities;
}

/** The server's id on the account routes: the Coordinator's own accounts, signed in through pi's login on the server. */
export const COORDINATOR_HOST_ID = 'server';

export const isCoordinatorHost = (host: Pick<AccountHost, 'id'>) => host.id === COORDINATOR_HOST_ID;

const hostBase = (teamId: string, hostId: string) =>
  `/api/teams/${teamId}/machines/${encodeURIComponent(hostId)}/accounts`;
const base = (teamId: string, hostId: string, vendor: AccountVendor) =>
  `${hostBase(teamId, hostId)}/${vendor}`;
const loginPath = (teamId: string, hostId: string, loginId: string) =>
  `${hostBase(teamId, hostId)}/logins/${encodeURIComponent(loginId)}`;

/** An OAR session's record: which host it runs on, and its account. */
export const oarSessionQuery = (sessionId: string | null) => ({
  queryKey: ['oar-session', sessionId] as const,
  queryFn: () =>
    api.get<{ session?: unknown }>(`/api/oar/sessions/${encodeURIComponent(sessionId ?? '')}`),
  select: (body: { session?: unknown }) => oarSessionSchema.safeParse(body.session).data ?? null,
  staleTime: 30_000,
});

function hostOfMachine(machine: MachineRecord): AccountHost | null {
  const accounts = machine.capabilities?.accounts;
  if (accounts === undefined) return null;
  return {
    id: machine.id,
    name: machine.name,
    kind: machine.kind,
    online: machine.online,
    lastSeenAt: machine.lastSeenAt ?? null,
    ...(machine.capabilities !== undefined ? { capabilities: machine.capabilities } : {}),
    accounts,
  };
}

const serverAccountsKey = (teamId: string) => ['server-accounts', teamId] as const;

/** The Coordinator's accounts on the server; null where the server keeps none (a server from before s127 answers 404). */
function useServerAccounts(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    queryKey: serverAccountsKey(teamId ?? ''),
    queryFn: async (): Promise<MachineAccountsCapabilities | null> => {
      try {
        const body = await api.get<{ accounts?: unknown }>(
          hostBase(teamId ?? '', COORDINATOR_HOST_ID),
        );
        return machineAccountsCapabilitiesSchema.safeParse(body?.accounts).data ?? null;
      } catch (error) {
        if (error instanceof ApiError && error.status === 404) return null;
        throw error;
      }
    },
    enabled: enabled && teamId !== undefined,
  });
}

function coordinatorHost(accounts: MachineAccountsCapabilities): AccountHost {
  return {
    id: COORDINATOR_HOST_ID,
    name: 'Coordinator',
    kind: 'remote',
    online: true,
    lastSeenAt: null,
    accounts,
  };
}

export interface AccountHosts {
  hosts: AccountHost[];
  /** Runners registered with the team, whether or not they report accounts. */
  runnerCount: number;
  query: { isPending: boolean; isError: boolean; isFetching: boolean; refetch: () => unknown };
}

/**
 * Every host that keeps accounts: the Coordinator's server first, then each runner that reports accounts, in the team's
 * order. The list waits for both, so the Coordinator never arrives after the runners; a failed read of the server's
 * accounts leaves it out rather than the runners.
 */
export function useAccountHosts(): AccountHosts {
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live);
  const serverQ = useServerAccounts(teamId, live);
  const machines = machinesQ.data ?? [];
  const server = serverQ.data ?? null;
  return {
    hosts: [
      ...(server === null ? [] : [coordinatorHost(server)]),
      ...machines.flatMap((machine) => hostOfMachine(machine) ?? []),
    ],
    runnerCount: machines.length,
    query: {
      isPending: live && (machinesQ.isPending || serverQ.isPending),
      isError: live && machinesQ.isError,
      isFetching: machinesQ.isFetching || serverQ.isFetching,
      refetch: () => Promise.all([machinesQ.refetch(), serverQ.refetch()]),
    },
  };
}

export interface AccountSwitchSettings {
  runningSessions: AccountSwitchRunningSessionsMode;
  automatic: boolean | null;
}

/** The team's switch settings, on its record (`GET /api/instance`). */
export function useAccountSwitchSettings(): AccountSwitchSettings {
  const { live } = useLiveData();
  const instance = useInstance(live).data?.instance ?? null;
  return {
    runningSessions: instance?.accountSwitchRunningSessions ?? 'ask',
    // Null while the team record does not carry the s125 setting: the toggle stays out of the page.
    automatic: instance?.automaticAccountSwitching ?? null,
  };
}

/** Saves a switch setting on the team record, shown at once and put back if the save fails (C24). */
export function patchAccountSwitchSettings(
  client: QueryClient,
  teamId: string,
  body: {
    accountSwitchRunningSessions?: AccountSwitchRunningSessionsMode;
    automaticAccountSwitching?: boolean;
  },
): Promise<void> {
  const before = client.getQueryData<InstanceEnvelope>(INSTANCE_QUERY_KEY);
  if (before?.instance != null)
    client.setQueryData<InstanceEnvelope>(INSTANCE_QUERY_KEY, {
      ...before,
      instance: { ...before.instance, ...body },
    });
  return api.patch<TeamRecord>(`/api/teams/${teamId}`, body).then(
    (saved) => {
      const current = client.getQueryData<InstanceEnvelope>(INSTANCE_QUERY_KEY);
      if (current !== undefined)
        client.setQueryData(INSTANCE_QUERY_KEY, { ...current, instance: saved });
    },
    (error: unknown) => {
      client.setQueryData(INSTANCE_QUERY_KEY, before);
      throw error;
    },
  );
}

type VendorEdit = (slot: MachineVendorAccounts) => MachineVendorAccounts;

/** Rewrites one host's accounts for one vendor in the query cache, so a change shows in the same frame (C24). */
function editCachedVendor(
  client: QueryClient,
  teamId: string,
  hostId: string,
  vendor: AccountVendor,
  edit: VendorEdit,
): () => void {
  if (hostId === COORDINATOR_HOST_ID) {
    const serverKey = serverAccountsKey(teamId);
    const accounts = client.getQueryData<MachineAccountsCapabilities | null>(serverKey);
    const slot = accounts?.[vendor];
    if (accounts == null || slot === undefined) return () => {};
    client.setQueryData(serverKey, { ...accounts, [vendor]: edit(slot) });
    return () => client.setQueryData(serverKey, accounts);
  }
  const key = ['machines', teamId] as const;
  const before = client.getQueryData<MachineRecord[]>(key);
  if (before === undefined) return () => {};
  client.setQueryData<MachineRecord[]>(
    key,
    before.map((machine) => {
      const slot = machine.capabilities?.accounts?.[vendor];
      if (machine.id !== hostId || slot === undefined || machine.capabilities == null)
        return machine;
      return {
        ...machine,
        capabilities: {
          ...machine.capabilities,
          accounts: { ...machine.capabilities.accounts, [vendor]: edit(slot) },
        },
      };
    }),
  );
  return () => client.setQueryData(key, before);
}

function refreshHosts(client: QueryClient, teamId: string, hostId: string) {
  void client.invalidateQueries({
    queryKey: hostId === COORDINATOR_HOST_ID ? serverAccountsKey(teamId) : ['machines', teamId],
  });
}

function optimistic<T>(
  client: QueryClient,
  teamId: string,
  hostId: string,
  vendor: AccountVendor,
  edit: VendorEdit,
  call: () => Promise<T>,
): Promise<T> {
  const undo = editCachedVendor(client, teamId, hostId, vendor, edit);
  return call().then(
    (value) => {
      refreshHosts(client, teamId, hostId);
      return value;
    },
    (error: unknown) => {
      undo();
      refreshHosts(client, teamId, hostId);
      throw error;
    },
  );
}

const editAccount =
  (accountId: string, patch: Partial<MachineAccountEntry>): VendorEdit =>
  (slot) => ({
    ...slot,
    accounts: slot.accounts.map((account) =>
      account.id === accountId ? { ...account, ...patch } : account,
    ),
  });

/** The account calls of one team; each one shows its change at once and puts it back when the call fails. */
export function useAccountCalls() {
  const client = useQueryClient();
  const { teamId } = useLiveData();
  const team = teamId ?? '';
  return {
    setActive: (hostId: string, vendor: AccountVendor, accountId: string) =>
      optimistic(
        client,
        team,
        hostId,
        vendor,
        (slot) => ({ ...slot, activeAccountId: accountId }),
        () =>
          api.put<SetActiveAccountResponse>(`${base(team, hostId, vendor)}/active`, { accountId }),
      ),
    moveSessions: (hostId: string, vendor: AccountVendor, sessionIds: string[]) =>
      api.post<unknown>(`${base(team, hostId, vendor)}/move-sessions`, { sessionIds }),
    patch: (
      hostId: string,
      vendor: AccountVendor,
      accountId: string,
      body: { label?: string; paused?: boolean },
    ) =>
      optimistic(client, team, hostId, vendor, editAccount(accountId, body), () =>
        api.patch<unknown>(`${base(team, hostId, vendor)}/${encodeURIComponent(accountId)}`, body),
      ),
    reorder: (hostId: string, vendor: AccountVendor, accountIds: string[]) =>
      optimistic(
        client,
        team,
        hostId,
        vendor,
        (slot) => ({
          ...slot,
          accounts: accountIds.flatMap(
            (id) => slot.accounts.find((account) => account.id === id) ?? [],
          ),
        }),
        () => api.put<unknown>(`${base(team, hostId, vendor)}/order`, { accountIds }),
      ),
    remove: (hostId: string, vendor: AccountVendor, accountId: string) =>
      optimistic(
        client,
        team,
        hostId,
        vendor,
        (slot) => {
          const remaining = slot.accounts.filter((account) => account.id !== accountId);
          return {
            ...slot,
            accounts: remaining,
            activeAccountId:
              slot.activeAccountId === accountId
                ? (remaining[0]?.id ?? null)
                : slot.activeAccountId,
          };
        },
        () => api.del<unknown>(`${base(team, hostId, vendor)}/${encodeURIComponent(accountId)}`),
      ),
    switchSessionAccount: async (sessionId: string, accountId: string) => {
      const res = await api.put<{ ok: true; restarted: boolean; session?: unknown }>(
        `/api/oar/sessions/${encodeURIComponent(sessionId)}/account`,
        { accountId },
      );
      if (res.session !== undefined) {
        client.setQueryData(['oar-session', sessionId], { session: res.session });
      }
      await client.invalidateQueries({ queryKey: ['oar-session', sessionId] });
      return res;
    },
    startLogin: (hostId: string, vendor: AccountVendor, body: StartAccountLoginBody) =>
      api.post<{ loginId: string }>(`${base(team, hostId, vendor)}/login`, body),
    submitCode: (hostId: string, loginId: string, code: string) =>
      api.post<unknown>(`${loginPath(team, hostId, loginId)}/code`, { code }),
    cancelLogin: (hostId: string, loginId: string) =>
      api.post<unknown>(`${loginPath(team, hostId, loginId)}/cancel`),
  };
}

export type AccountCalls = ReturnType<typeof useAccountCalls>;

/** A login in progress: read once, then kept current by the team stream's `account_login` events. */
export function useAccountLogin(target: { hostId: string; loginId: string } | null) {
  const { teamId } = useLiveData();
  return useQuery({
    queryKey: [ACCOUNT_LOGIN_KEY, target?.loginId ?? null] as const,
    queryFn: () =>
      target === null
        ? null
        : api.get<AccountLoginPayload>(loginPath(teamId ?? '', target.hostId, target.loginId)),
    enabled: target !== null && teamId !== undefined,
    staleTime: Number.POSITIVE_INFINITY,
  });
}
