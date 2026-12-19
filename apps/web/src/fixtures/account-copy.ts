import type { MachineAccountsCapabilities } from '@cairn/shared';
import type { FixtureSet, MachineRow } from './records.js';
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

export const accountCopyScenario: FixtureSet = {
  ...subscriptionsOverview,
  resources: {
    ...base,
    machines: [
      ...(base.machines ?? []),
      linuxRunner('m-build-box', 'build-box', ALL_EMPTY),
      linuxRunner('m-ci-01', 'ci-01', CODEX_ONLY),
    ],
    accounts: {
      routing: base.accounts?.routing ?? { connections: [] },
      automaticAccountSwitching: false,
      copyFailures: { 'm-build-box': 'runner-outdated' },
    },
  },
};
