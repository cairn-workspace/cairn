import type { AccountSync, MachineAccountsCapabilities } from '@cairn/shared';
import type { FixtureSet, MachineRow } from '../src/types/records.js';
import { RESOURCES } from './resources.js';
import { subscriptionsOverview } from './subscriptions.js';

const EMPTY = { activeAccountId: null, accounts: [] };

const CODEX_ONLY: MachineAccountsCapabilities = { codex: EMPTY, opencode: EMPTY };

const ALL_EMPTY: MachineAccountsCapabilities = {
  ...CODEX_ONLY,
  claude: EMPTY,
  devin: EMPTY,
  antigravity: EMPTY,
  codebuddy: EMPTY,
};

const linuxRunner = (
  id: string,
  name: string,
  accounts: MachineAccountsCapabilities,
): MachineRow => ({
  id,
  kind: 'remote',
  displayName: name,
  registeredName: name,
  hostname: name,
  online: true,
  enabledRuntimes: ['pi', 'claude-code', 'codex', 'antigravity', 'devin', 'codebuddy'],
  capabilities: { mcpServers: [], skills: [], osPlatform: 'linux', accounts },
});

const base = subscriptionsOverview.resources ?? RESOURCES;

const OFFLINE_DEVIN = {
  activeAccountId: 'acct-win-dv-1',
  accounts: [
    {
      id: 'acct-win-dv-1',
      label: 'build@company.com',
      identity: 'build@company.com',
      plan: 'Team',
      state: 'signed-in' as const,
      paused: false,
    },
  ],
};

const machines = [
  ...(base.machines ?? []).map((machine) =>
    machine.id === 'm-windows' && machine.capabilities?.accounts !== undefined
      ? {
          ...machine,
          capabilities: {
            ...machine.capabilities,
            accounts: { ...machine.capabilities.accounts, devin: OFFLINE_DEVIN },
          },
        }
      : machine,
  ),
  linuxRunner('m-build-box', 'build-box', ALL_EMPTY),
  linuxRunner('m-ci-01', 'ci-01', CODEX_ONLY),
];

const accounts = {
  routing: base.accounts?.routing ?? { connections: [] },
  automaticAccountSwitching: false,
  copyFailures: { 'm-build-box': 'runner-outdated' as const },
};

export const accountSyncScenario: FixtureSet = {
  ...subscriptionsOverview,
  resources: { ...base, machines, accounts },
};

const AUTO_SYNCS: AccountSync[] = [
  {
    id: 'sync_devin_qq',
    vendor: 'devin',
    identityKey: 'who:owner@example.com',
    sourceHostId: 'm-tw-dev',
    accountId: 'acct-tw-dv-1',
    auto: true,
    targets: [],
  },
  {
    id: 'sync_devin_build',
    vendor: 'devin',
    identityKey: 'who:build@company.com',
    sourceHostId: 'm-windows',
    accountId: 'acct-win-dv-1',
    auto: true,
    targets: [],
  },
];

const QQ_ON = (id: string) => ({
  id,
  label: 'owner@example.com',
  identity: 'owner@example.com',
  plan: 'Free',
  state: 'signed-in' as const,
  paused: false,
});

const syncedMachines = machines.map((machine): MachineRow => {
  const capabilities = machine.capabilities;
  const devin = capabilities?.accounts?.devin;
  if (
    (machine.id !== 'm-mac-mini' && machine.id !== 'm-build-box') ||
    capabilities?.accounts === undefined ||
    devin === undefined
  )
    return machine;
  const copy = QQ_ON('acct-tw-dv-1');
  return {
    ...machine,
    capabilities: {
      ...capabilities,
      accounts: {
        ...capabilities.accounts,
        devin: {
          activeAccountId: devin.activeAccountId ?? copy.id,
          accounts: [...devin.accounts, copy],
        },
      },
    },
  };
});

export const accountSyncAutoScenario: FixtureSet = {
  ...subscriptionsOverview,
  resources: {
    ...base,
    machines: syncedMachines,
    accounts: { ...accounts, copyFailures: {}, syncs: AUTO_SYNCS },
  },
};
