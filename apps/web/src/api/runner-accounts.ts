import {
  ACCOUNT_COPY_MODE,
  type AccountCopyFailure,
  type AccountLoginMode,
  type AccountLoginPayload,
  type AccountSwitchRunningSessionsMode,
  type AccountSync,
  type AccountVendor,
  accountSyncsResponseSchema,
  type MachineAccountEntry,
  type MachineAccountsCapabilities,
  type MachineRecord,
  type MachineVendorAccounts,
  oarHandoffTargetsResponseSchema,
  oarSessionSchema,
  type TeamRecord,
} from '@cairn/shared';
import { RESOURCES } from '@fixtures/resources.js';
import { resolveScenario } from '@fixtures/scenario.js';
import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { useI18n } from '../i18n/provider.js';
import type { FixtureSet } from '../types/records.js';
import { api } from './client.js';
import { INSTANCE_QUERY_KEY, type InstanceEnvelope, useInstance, useMachines } from './hooks.js';
import type { MachineView } from './machine-view.js';
import { useLiveData } from './provider.js';
import { serverAccountsKey, serverAccountsQuery } from './settings-queries.js';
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
  mode?: AccountLoginMode;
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

interface FixtureOverlayState {
  hostAccounts: Record<string, MachineAccountsCapabilities>;
  globalOrders: Record<string, string[]>;
  syncs: Record<string, AccountSync>;
  seeded?: boolean;
  runningSessions?: AccountSwitchRunningSessionsMode;
  automatic?: boolean;
}

const EMPTY_FIXTURE_STATE: FixtureOverlayState = {
  hostAccounts: {},
  globalOrders: {},
  syncs: {},
};

let fixtureState: FixtureOverlayState = EMPTY_FIXTURE_STATE;
let fixtureSourceKey = '';
const fixtureListeners = new Set<() => void>();

function notifyFixture() {
  for (const listener of fixtureListeners) listener();
}

function useFixtureOverlay(): FixtureOverlayState {
  const [, setTick] = useState(0);
  useEffect(() => {
    const listener = () => setTick((count) => count + 1);
    fixtureListeners.add(listener);
    return () => {
      fixtureListeners.delete(listener);
    };
  }, []);
  return fixtureState;
}

function syncFixtureSeed(sourceKey: string) {
  if (fixtureSourceKey !== sourceKey) {
    fixtureSourceKey = sourceKey;
    fixtureState = EMPTY_FIXTURE_STATE;
  }
}

function ensureFixtureHostAccounts(
  baseHosts: readonly AccountHost[],
  hostId: string,
): MachineAccountsCapabilities | undefined {
  if (fixtureState.hostAccounts[hostId] !== undefined) return fixtureState.hostAccounts[hostId];
  const baseHost = baseHosts.find((host) => host.id === hostId);
  if (baseHost === undefined) return undefined;
  const copy = structuredClone(baseHost.accounts);
  fixtureState = {
    ...fixtureState,
    hostAccounts: { ...fixtureState.hostAccounts, [hostId]: copy },
  };
  return copy;
}

function editFixtureVendor(
  baseHosts: readonly AccountHost[],
  hostId: string,
  vendor: AccountVendor,
  edit: (slot: MachineVendorAccounts) => MachineVendorAccounts,
) {
  const hostAccounts = ensureFixtureHostAccounts(baseHosts, hostId);
  const slot = hostAccounts?.[vendor];
  if (hostAccounts === undefined || slot === undefined) return;
  fixtureState = {
    ...fixtureState,
    hostAccounts: {
      ...fixtureState.hostAccounts,
      [hostId]: { ...hostAccounts, [vendor]: edit(slot) },
    },
  };
  notifyFixture();
}

const COPY_STEP_MS = 700;
const IMPORT_POLL_MS = 400;
const IMPORT_WAIT_MS = 60_000;
const FIXTURE_AUTHORIZE_URL =
  'https://claude.ai/oauth/authorize?code=true&client_id=fixture&response_type=code&scope=user%3Ainference';

function setFixtureSync(sync: AccountSync) {
  fixtureState = { ...fixtureState, syncs: { ...fixtureState.syncs, [sync.id]: sync } };
  notifyFixture();
}

function landFixtureCopy(
  baseHosts: readonly AccountHost[],
  sync: AccountSync,
  targetHostId: string,
): void {
  const source = (fixtureState.hostAccounts[sync.sourceHostId] ??
    baseHosts.find((host) => host.id === sync.sourceHostId)?.accounts)?.[sync.vendor];
  const account = source?.accounts.find((row) => row.id === sync.accountId);
  if (account === undefined) return;
  const who = account.identity ?? account.label;
  editFixtureVendor(baseHosts, targetHostId, sync.vendor, (slot) => {
    const existing = slot.accounts.find((row) => (row.identity ?? row.label) === who);
    const id =
      existing?.id ??
      (slot.accounts.some((row) => row.id === sync.accountId)
        ? `${sync.accountId}_${targetHostId}`
        : sync.accountId);
    const { usage: _usage, ...rest } = account;
    const copied = { ...rest, id, state: 'signed-in' as const };
    return {
      activeAccountId: slot.activeAccountId ?? id,
      accounts:
        existing === undefined
          ? [...slot.accounts, copied]
          : slot.accounts.map((row) => (row.id === existing.id ? copied : row)),
    };
  });
}

function runFixtureCopy(
  baseHosts: readonly AccountHost[],
  failures: Readonly<Record<string, AccountCopyFailure>>,
  syncId: string,
  hostIds: readonly string[],
): void {
  const start = fixtureState.syncs[syncId];
  if (start === undefined) return;
  const known = new Set(start.targets.map((target) => target.hostId));
  setFixtureSync({
    ...start,
    targets: [
      ...start.targets.map((target) =>
        hostIds.includes(target.hostId)
          ? { hostId: target.hostId, state: 'copying' as const }
          : target,
      ),
      ...hostIds
        .filter((hostId) => !known.has(hostId))
        .map((hostId) => ({ hostId, state: 'copying' as const })),
    ],
  });
  hostIds.forEach((hostId, index) => {
    setTimeout(
      () => {
        const current = fixtureState.syncs[syncId];
        if (current === undefined) return;
        const failure = failures[hostId];
        if (failure === undefined) landFixtureCopy(baseHosts, current, hostId);
        setFixtureSync({
          ...current,
          targets: current.targets.map((target) =>
            target.hostId !== hostId
              ? target
              : failure === undefined
                ? { hostId, state: 'completed' }
                : { hostId, state: 'failed', failure },
          ),
        });
      },
      COPY_STEP_MS * (index + 1),
    );
  });
}

function seedFixture(fixture: FixtureSet) {
  if (fixtureState.seeded === true) return;
  const seeded = fixture.resources?.accounts?.syncs ?? [];
  fixtureState = {
    ...fixtureState,
    seeded: true,
    syncs: Object.fromEntries(seeded.map((sync) => [sync.id, sync])),
  };
}

const accountSyncsKey = (teamId: string) => ['account-syncs', teamId] as const;
const syncsPath = (teamId: string) => `/api/teams/${teamId}/account-syncs`;

export function useAccountSyncs(): readonly AccountSync[] {
  const { live, teamId } = useLiveData();
  const overlay = useFixtureOverlay();
  const query = useQuery({
    queryKey: accountSyncsKey(teamId ?? ''),
    queryFn: async () => {
      const body = await api.get<unknown>(syncsPath(teamId ?? ''));
      return accountSyncsResponseSchema.safeParse(body).data?.syncs ?? [];
    },
    enabled: live && teamId !== undefined,
  });
  return live ? (query.data ?? []) : Object.values(overlay.syncs);
}

export function useAccountSync(syncId: string | null): AccountSync | null {
  const syncs = useAccountSyncs();
  return syncId === null ? null : (syncs.find((sync) => sync.id === syncId) ?? null);
}

export function useAccountSyncFor(vendor: AccountVendor, identityKey: string): AccountSync | null {
  const syncs = useAccountSyncs();
  return syncs.find((sync) => sync.vendor === vendor && sync.identityKey === identityKey) ?? null;
}

/** An OAR session's record: which host it runs on, and its account. */
export const oarSessionQuery = (sessionId: string | null) => ({
  queryKey: ['oar-session', sessionId] as const,
  queryFn: () =>
    api.get<{ session?: unknown }>(`/api/oar/sessions/${encodeURIComponent(sessionId ?? '')}`),
  select: (body: { session?: unknown }) => oarSessionSchema.safeParse(body.session).data ?? null,
  staleTime: 30_000,
});

export const oarHandoffTargetsKey = (sessionId: string) =>
  ['oar-handoff-targets', sessionId] as const;

export const oarHandoffTargetsQuery = (sessionId: string, streamSeq: number) => ({
  queryKey: [...oarHandoffTargetsKey(sessionId), streamSeq] as const,
  placeholderData: <T>(previous: T | undefined) => previous,
  queryFn: () =>
    api.get<unknown>(`/api/oar/sessions/${encodeURIComponent(sessionId)}/handoff-targets`),
  select: (body: unknown) => oarHandoffTargetsResponseSchema.safeParse(body).data?.targets ?? [],
});

export function hostOfMachine(machine: MachineView): AccountHost | null {
  const accounts = machine.capabilities?.accounts;
  if (accounts === undefined) return null;
  return {
    id: machine.id,
    name: machine.displayName,
    kind: machine.kind,
    online: machine.online,
    lastSeenAt: machine.lastSeenAt ?? null,
    ...(machine.capabilities !== undefined ? { capabilities: machine.capabilities } : {}),
    accounts,
  };
}

/** The Coordinator's accounts on the server; null where the server keeps none (a server from before s127 answers 404). */
function useServerAccounts(teamId: string | undefined, enabled: boolean) {
  return useQuery({
    ...serverAccountsQuery(teamId),
    enabled: enabled && teamId !== undefined,
  });
}

function coordinatorHost(accounts: MachineAccountsCapabilities, name: string): AccountHost {
  return {
    id: COORDINATOR_HOST_ID,
    name,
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
function useCurrentFixture(): FixtureSet {
  const [searchParams] = useSearchParams();
  return resolveScenario(searchParams);
}

function fixtureBaseHosts(
  fixture: FixtureSet,
  serverName: string,
): {
  hosts: AccountHost[];
  runnerCount: number;
} {
  const rawMachines = fixture.resources?.machines ?? RESOURCES.machines;
  const serverAccounts = fixture.resources?.accounts?.serverAccounts;
  const machineHosts = rawMachines.flatMap((m, idx) => {
    const accounts = m.capabilities?.accounts;
    if (accounts === undefined) return [];
    return [
      {
        id: m.id ?? `fixture-m-${idx}`,
        name: m.displayName,
        kind: m.kind ?? 'remote',
        online: m.online ?? true,
        lastSeenAt: m.lastSeenAt ?? null,
        capabilities: m.capabilities,
        accounts,
      } satisfies AccountHost,
    ];
  });
  const hosts = [
    ...(serverAccounts === undefined ? [] : [coordinatorHost(serverAccounts, serverName)]),
    ...machineHosts,
  ];
  return { hosts, runnerCount: rawMachines.length };
}

export function useAccountHosts(options?: { includeServer?: boolean }): AccountHosts {
  const { live, teamId } = useLiveData();
  const includeServer = options?.includeServer ?? true;
  const fixture = useCurrentFixture();
  const machinesQ = useMachines(teamId, live);
  const serverQ = useServerAccounts(teamId, live && includeServer);
  const overlay = useFixtureOverlay();
  const serverName = useI18n().t('Cairn 服务器');

  if (!live) {
    const baseData = fixtureBaseHosts(fixture, serverName);
    const sourceKey = `${fixture.now}:${baseData.hosts.map((h) => h.id).join(',')}`;
    syncFixtureSeed(sourceKey);
    seedFixture(fixture);
    const hosts = baseData.hosts.map((host) => ({
      ...host,
      accounts: overlay.hostAccounts[host.id] ?? host.accounts,
    }));
    return {
      hosts,
      runnerCount: baseData.runnerCount,
      query: {
        isPending: false,
        isError: false,
        isFetching: false,
        refetch: () => Promise.resolve(),
      },
    };
  }

  const machines = machinesQ.data ?? [];
  const server = includeServer ? (serverQ.data ?? null) : null;
  return {
    hosts: [
      ...(server === null ? [] : [coordinatorHost(server, serverName)]),
      ...machines.flatMap((machine) => hostOfMachine(machine) ?? []),
    ],
    runnerCount: machines.length,
    query: {
      isPending: live && (machinesQ.isPending || (includeServer && serverQ.isPending)),
      isError: live && machinesQ.isError,
      isFetching: machinesQ.isFetching || (includeServer && serverQ.isFetching),
      refetch: () =>
        includeServer ? Promise.all([machinesQ.refetch(), serverQ.refetch()]) : machinesQ.refetch(),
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
  const fixture = useCurrentFixture();
  const instance = useInstance(live).data?.instance ?? null;
  const overlay = useFixtureOverlay();
  if (!live) {
    return {
      runningSessions: overlay.runningSessions ?? 'ask',
      automatic:
        overlay.automatic ?? fixture.resources?.accounts?.automaticAccountSwitching ?? null,
    };
  }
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
  if (teamId === '') {
    fixtureState = {
      ...fixtureState,
      ...(body.accountSwitchRunningSessions !== undefined
        ? { runningSessions: body.accountSwitchRunningSessions }
        : {}),
      ...(body.automaticAccountSwitching !== undefined
        ? { automatic: body.automaticAccountSwitching }
        : {}),
    };
    notifyFixture();
    return Promise.resolve();
  }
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

export type AccountRemovalScope = 'this-runner' | 'everywhere';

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

function refreshSyncs(client: QueryClient, teamId: string) {
  void client.invalidateQueries({ queryKey: accountSyncsKey(teamId) });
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

function confirmed<T>(
  client: QueryClient,
  teamId: string,
  hostId: string,
  vendor: AccountVendor,
  edit: VendorEdit,
  call: () => Promise<T>,
): Promise<T> {
  return call().then(
    (value) => {
      editCachedVendor(client, teamId, hostId, vendor, edit);
      refreshHosts(client, teamId, hostId);
      return value;
    },
    (error: unknown) => {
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

export function useGlobalPriorityOrder(vendor: AccountVendor) {
  const overlay = useFixtureOverlay();
  const order = overlay.globalOrders[vendor] ?? null;
  const setOrder = (nextIds: string[] | null) => {
    const nextOrders = { ...fixtureState.globalOrders };
    if (nextIds === null) {
      delete nextOrders[vendor];
    } else {
      nextOrders[vendor] = nextIds;
    }
    fixtureState = {
      ...fixtureState,
      globalOrders: nextOrders,
    };
    notifyFixture();
  };
  return { order, setOrder };
}

const lookingTeams = new Map<string, number>();

function askRunnersToLook(teamId: string): void {
  void api.post(`/api/teams/${teamId}/account-logins/refresh`).catch(() => undefined);
}

function lookAgainOnFocus(): void {
  for (const teamId of lookingTeams.keys()) askRunnersToLook(teamId);
}

export function useLookForHostLogins(): void {
  const { live, teamId } = useLiveData();
  useEffect(() => {
    if (!live || teamId === undefined) return;
    askRunnersToLook(teamId);
    if (lookingTeams.size === 0) window.addEventListener('focus', lookAgainOnFocus);
    lookingTeams.set(teamId, (lookingTeams.get(teamId) ?? 0) + 1);
    return () => {
      const left = (lookingTeams.get(teamId) ?? 1) - 1;
      if (left > 0) lookingTeams.set(teamId, left);
      else lookingTeams.delete(teamId);
      if (lookingTeams.size === 0) window.removeEventListener('focus', lookAgainOnFocus);
    };
  }, [live, teamId]);
}

export function useAccountCalls() {
  const client = useQueryClient();
  const { live, teamId } = useLiveData();
  const fixture = useCurrentFixture();
  const team = teamId ?? '';
  const serverName = useI18n().t('Cairn 服务器');
  const baseHosts = fixtureBaseHosts(fixture, serverName).hosts;
  const failures = fixture.resources?.accounts?.copyFailures ?? {};
  return {
    setActive: (hostId: string, vendor: AccountVendor, accountId: string) => {
      if (!live) {
        editFixtureVendor(baseHosts, hostId, vendor, (slot) => ({
          ...slot,
          activeAccountId: accountId,
        }));
        return Promise.resolve({ ok: true as const, runningSessions: [] });
      }
      return confirmed(
        client,
        team,
        hostId,
        vendor,
        (slot) => ({ ...slot, activeAccountId: accountId }),
        () =>
          api.put<SetActiveAccountResponse>(`${base(team, hostId, vendor)}/active`, {
            accountId,
          }),
      );
    },
    moveSessions: (hostId: string, vendor: AccountVendor, sessionIds: string[]) =>
      !live
        ? Promise.resolve({ ok: true })
        : api.post<unknown>(`${base(team, hostId, vendor)}/move-sessions`, { sessionIds }),
    patch: (
      hostId: string,
      vendor: AccountVendor,
      accountId: string,
      body: { label?: string; paused?: boolean },
    ) => {
      if (!live) {
        editFixtureVendor(baseHosts, hostId, vendor, editAccount(accountId, body));
        return Promise.resolve({ ok: true });
      }
      return optimistic(client, team, hostId, vendor, editAccount(accountId, body), () =>
        api.patch<unknown>(`${base(team, hostId, vendor)}/${encodeURIComponent(accountId)}`, body),
      );
    },
    reorder: (hostId: string, vendor: AccountVendor, accountIds: string[]) => {
      if (!live) {
        editFixtureVendor(baseHosts, hostId, vendor, (slot) => ({
          ...slot,
          accounts: accountIds.flatMap(
            (id) => slot.accounts.find((account) => account.id === id) ?? [],
          ),
        }));
        return Promise.resolve({ ok: true });
      }
      return optimistic(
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
      );
    },
    remove: (
      hostId: string,
      vendor: AccountVendor,
      accountId: string,
      scope: AccountRemovalScope,
    ) => {
      if (!live) {
        editFixtureVendor(baseHosts, hostId, vendor, (slot) => {
          const remaining = slot.accounts.filter((account) => account.id !== accountId);
          return {
            ...slot,
            accounts: remaining,
            activeAccountId:
              slot.activeAccountId === accountId
                ? (remaining[0]?.id ?? null)
                : slot.activeAccountId,
          };
        });
        return Promise.resolve({ ok: true });
      }
      return confirmed(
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
        () =>
          api.del<unknown>(
            `${base(team, hostId, vendor)}/${encodeURIComponent(accountId)}${scope === 'everywhere' ? '?everywhere=1' : ''}`,
          ),
      );
    },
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
    sync: (
      source: { hostId: string; accountId: string; identityKey: string },
      vendor: AccountVendor,
      targetHostIds: readonly string[],
      auto: boolean,
    ): Promise<{ syncId: string }> => {
      if (live)
        return api
          .post<{ syncId: string }>(syncsPath(team), {
            vendor,
            sourceMachineId: source.hostId,
            accountId: source.accountId,
            targetMachineIds: targetHostIds,
            auto,
          })
          .then((result) => {
            refreshSyncs(client, team);
            return result;
          });
      const syncId = `sync_${vendor}_${source.identityKey.replace(/[^a-z0-9]/gi, '_')}`;
      const sync: AccountSync = {
        id: syncId,
        vendor,
        identityKey: source.identityKey,
        sourceHostId: source.hostId,
        accountId: source.accountId,
        auto,
        targets: targetHostIds.map((hostId) => ({ hostId, state: 'copying' })),
      };
      if (ACCOUNT_COPY_MODE[vendor] === 'authorize-once' && targetHostIds.length > 0) {
        setFixtureSync({ ...sync, authorize: { url: FIXTURE_AUTHORIZE_URL } });
        return Promise.resolve({ syncId });
      }
      setFixtureSync({ ...sync, targets: [] });
      runFixtureCopy(baseHosts, failures, syncId, targetHostIds);
      return Promise.resolve({ syncId });
    },
    submitSyncCode: (syncId: string, code: string) => {
      if (live)
        return api.post<{ ok: true }>(`${syncsPath(team)}/${encodeURIComponent(syncId)}/code`, {
          code,
        });
      const sync = fixtureState.syncs[syncId];
      if (sync !== undefined) {
        const { authorize: _authorize, ...rest } = sync;
        setFixtureSync(rest);
        runFixtureCopy(
          baseHosts,
          failures,
          syncId,
          rest.targets
            .filter((target) => target.state === 'copying')
            .map((target) => target.hostId),
        );
      }
      return Promise.resolve({ ok: true as const });
    },
    cancelSyncAuthorization: (syncId: string) => {
      if (live)
        return api
          .post<{ ok: true }>(`${syncsPath(team)}/${encodeURIComponent(syncId)}/cancel`)
          .then(async (result) => {
            await client.invalidateQueries({ queryKey: accountSyncsKey(team) });
            return result;
          });
      const sync = fixtureState.syncs[syncId];
      if (sync?.authorize !== undefined) {
        const { authorize: _authorize, ...rest } = sync;
        setFixtureSync({
          ...rest,
          targets: rest.targets.map((target) =>
            target.state === 'copying'
              ? { hostId: target.hostId, state: 'failed', failure: 'needs-authorize' }
              : target,
          ),
        });
      }
      return Promise.resolve({ ok: true as const });
    },
    retrySync: (
      syncId: string,
      hostIds: readonly string[],
    ): Promise<{ ok: true; authorizing: boolean }> => {
      if (live)
        return api
          .post<{ ok: true; authorizing: boolean }>(
            `${syncsPath(team)}/${encodeURIComponent(syncId)}/retry`,
            { machineIds: hostIds },
          )
          .then(async (result) => {
            await client.invalidateQueries({ queryKey: accountSyncsKey(team) });
            return result;
          });
      const sync = fixtureState.syncs[syncId];
      const needsAuthorize = sync?.targets.some(
        (target) =>
          hostIds.includes(target.hostId) &&
          target.state === 'failed' &&
          target.failure === 'needs-authorize',
      );
      if (sync !== undefined && needsAuthorize === true) {
        setFixtureSync({
          ...sync,
          authorize: { url: FIXTURE_AUTHORIZE_URL },
          targets: sync.targets.map((target) =>
            hostIds.includes(target.hostId)
              ? { hostId: target.hostId, state: 'copying' as const }
              : target,
          ),
        });
        return Promise.resolve({ ok: true as const, authorizing: true });
      }
      runFixtureCopy(baseHosts, failures, syncId, hostIds);
      return Promise.resolve({ ok: true as const, authorizing: false });
    },
    setSyncAuto: (syncId: string, auto: boolean) => {
      if (live)
        return api
          .patch<{ ok: true }>(`${syncsPath(team)}/${encodeURIComponent(syncId)}`, { auto })
          .then((result) => {
            refreshSyncs(client, team);
            return result;
          });
      const sync = fixtureState.syncs[syncId];
      if (sync !== undefined) setFixtureSync({ ...sync, auto });
      return Promise.resolve({ ok: true as const });
    },
    startLogin: (hostId: string, vendor: AccountVendor, body: StartAccountLoginBody) =>
      api.post<{ loginId: string }>(`${base(team, hostId, vendor)}/login`, body),
    importLogin: async (hostId: string, vendor: AccountVendor): Promise<string> => {
      const { loginId } = await api.post<{ loginId: string }>(
        `${base(team, hostId, vendor)}/login`,
        { mode: 'import' } satisfies StartAccountLoginBody,
      );
      const deadline = Date.now() + IMPORT_WAIT_MS;
      for (;;) {
        const login = await api.get<AccountLoginPayload>(loginPath(team, hostId, loginId));
        if (login.state === 'completed' && login.accountId !== undefined) {
          refreshHosts(client, team, hostId);
          return login.accountId;
        }
        if (login.state === 'failed' || login.state === 'cancelled' || Date.now() > deadline)
          throw new Error(login.error ?? `${vendor} import did not finish`);
        await new Promise((resolve) => setTimeout(resolve, IMPORT_POLL_MS));
      }
    },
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
