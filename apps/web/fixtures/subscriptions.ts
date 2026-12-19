import type {
  MachineAccountEntry,
  MachineAccountsCapabilities,
  MachineAccountUsageWindow,
} from '@cairn/shared';
import type { FixtureSet } from '../src/types/records.js';
import { accountsDefault } from './accounts.js';
import { r7 } from './core.js';
import { RESOURCES } from './resources.js';

const NOW = r7(13, 14);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const window = (
  id: string,
  durationMs: number,
  usedPercent: number,
  resetsIn: number,
  scope?: MachineAccountUsageWindow['scope'],
): MachineAccountUsageWindow => ({
  name: id,
  id,
  durationMs,
  usedPercent,
  resetsAt: new Date(NOW + resetsIn).toISOString(),
  ...(scope === undefined ? {} : { scope }),
});

const account = (
  entry: Pick<MachineAccountEntry, 'id' | 'label' | 'state'> & Partial<MachineAccountEntry>,
): MachineAccountEntry => ({ paused: false, ...entry });

const CLAUDE_OUTLOOK = (state: MachineAccountEntry['state']) =>
  account({
    id: state === 'signed-in' ? 'acct-tw-cc-1' : 'acct-mba-cc-1',
    label: 'owner@outlook.com',
    identity: 'owner@outlook.com',
    plan: 'Ultra',
    state,
    ...(state === 'signed-in'
      ? {
          usage: {
            updatedAt: NOW - MINUTE,
            windows: [
              window('seven_day', 7 * DAY, 52, 3 * DAY),
              window('seven_day_fable', 7 * DAY, 0, 3 * DAY, { kind: 'model', name: 'Fable' }),
            ],
          },
        }
      : {}),
  });

const CODEX_PLUS = (id: string, used: number) =>
  account({
    id,
    label: 'owner@gmail.com',
    identity: 'owner@gmail.com',
    plan: 'plus',
    state: 'signed-in',
    usage: {
      updatedAt: NOW - 4 * MINUTE,
      windows: [window('five_hour', 5 * HOUR, used, 2 * HOUR)],
    },
  });

const DEVIN_QQ = (id: string) =>
  account({
    id,
    label: 'owner@qq.com',
    identity: 'owner@qq.com',
    plan: 'Free',
    state: 'signed-in',
  });

const STATIC_DEVIN = (state: MachineAccountEntry['state']) =>
  account({ id: 'static-devin', label: 'Devin 订阅', state });

const ANTIGRAVITY = (id: string, email: string, used: number) =>
  account({
    id,
    label: 'Antigravity',
    identity: email,
    plan: 'Google AI Ultra',
    state: 'signed-in',
    usage: {
      updatedAt: NOW - 3 * MINUTE,
      windows: [
        window('gemini-5h', 5 * HOUR, used, 2 * HOUR),
        window('gemini-weekly', 7 * DAY, 29, 4 * DAY),
      ],
    },
  });

const CODEBUDDY = (id: string) =>
  account({ id, label: 'CodeBuddy', state: 'signed-in', hostLogin: true });

const EMPTY = { activeAccountId: null, accounts: [] };

const TW_DEV_ACCOUNTS: MachineAccountsCapabilities = {
  claude: {
    activeAccountId: 'acct-tw-cc-1',
    accounts: [
      { ...CLAUDE_OUTLOOK('signed-in'), hostLogin: true },
      account({
        id: 'acct-tw-cc-2',
        label: 'backup@company.com',
        identity: 'backup@company.com',
        plan: 'Claude Pro',
        state: 'limited',
        limitedUntil: NOW + 3 * HOUR + 20 * MINUTE,
        usage: {
          updatedAt: NOW - MINUTE,
          windows: [
            window('five_hour', 5 * HOUR, 100, 3 * HOUR + 20 * MINUTE),
            window('seven_day', 7 * DAY, 84, 3 * DAY),
          ],
        },
      }),
    ],
  },
  codex: { activeAccountId: 'acct-tw-cx-1', accounts: [CODEX_PLUS('acct-tw-cx-1', 34)] },
  devin: {
    activeAccountId: 'acct-tw-dv-1',
    accounts: [STATIC_DEVIN('signed-out'), { ...DEVIN_QQ('acct-tw-dv-1'), hostLogin: true }],
  },
  opencode: EMPTY,
  antigravity: {
    activeAccountId: 'acct-tw-ag-1',
    accounts: [ANTIGRAVITY('acct-tw-ag-1', 'owner@gmail.com', 18)],
  },
  codebuddy: { activeAccountId: 'acct-tw-cb-1', accounts: [CODEBUDDY('acct-tw-cb-1')] },
};

const MINI_ACCOUNTS: MachineAccountsCapabilities = {
  claude: EMPTY,
  codex: EMPTY,
  devin: { activeAccountId: 'static-devin', accounts: [STATIC_DEVIN('signed-in')] },
  opencode: EMPTY,
  antigravity: {
    activeAccountId: 'acct-mini-ag-1',
    accounts: [ANTIGRAVITY('acct-mini-ag-1', 'mini@gmail.com', 41)],
  },
  codebuddy: EMPTY,
};

const MACBOOK_ACCOUNTS: MachineAccountsCapabilities = {
  claude: { activeAccountId: 'acct-mba-cc-1', accounts: [CLAUDE_OUTLOOK('signed-out')] },
  codex: { activeAccountId: 'acct-mba-cx-1', accounts: [CODEX_PLUS('acct-mba-cx-1', 31)] },
  devin: {
    activeAccountId: 'acct-mba-dv-1',
    accounts: [STATIC_DEVIN('signed-out'), DEVIN_QQ('acct-mba-dv-1')],
  },
  opencode: EMPTY,
  antigravity: {
    activeAccountId: 'acct-mba-ag-1',
    accounts: [ANTIGRAVITY('acct-mba-ag-1', 'family@gmail.com', 7)],
  },
  codebuddy: { activeAccountId: 'acct-mba-cb-1', accounts: [CODEBUDDY('acct-mba-cb-1')] },
};

const WINDOWS_ACCOUNTS: MachineAccountsCapabilities = {
  claude: EMPTY,
  codex: { activeAccountId: 'acct-win-cx-1', accounts: [CODEX_PLUS('acct-win-cx-1', 12)] },
  devin: EMPTY,
  opencode: EMPTY,
  antigravity: EMPTY,
  codebuddy: EMPTY,
};

export const subscriptionsOverview: FixtureSet = {
  ...accountsDefault,
  now: NOW,
  resources: {
    ...RESOURCES,
    providers: RESOURCES.providers ?? [],
    machines: [
      {
        id: 'm-tw-dev',
        kind: 'local',
        displayName: 'tw-dev',
        registeredName: 'tw-dev',
        hostname: 'tw-dev',
        online: true,
        isDefault: true,
        enabledRuntimes: ['pi', 'claude-code', 'codex', 'antigravity', 'devin', 'codebuddy'],
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'linux',
          accounts: TW_DEV_ACCOUNTS,
        },
      },
      {
        id: 'm-mac-mini',
        kind: 'remote',
        displayName: "Ian's Mac mini",
        registeredName: 'Ians-Mac-mini.local',
        hostname: 'Ians-Mac-mini.local',
        online: true,
        enabledRuntimes: ['pi', 'antigravity'],
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'darwin',
          computerName: "Ian's Mac mini",
          accounts: MINI_ACCOUNTS,
        },
      },
      {
        id: 'm-macbook-air',
        kind: 'remote',
        displayName: "xmon's MacBook Air",
        registeredName: 'xmonsMac-3574.local',
        hostname: 'xmonsMac-3574.local',
        online: true,
        enabledRuntimes: ['pi', 'claude-code', 'codex', 'antigravity', 'devin', 'codebuddy'],
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'darwin',
          computerName: "xmon's MacBook Air",
          accounts: MACBOOK_ACCOUNTS,
        },
      },
      {
        id: 'm-windows',
        kind: 'remote',
        displayName: 'DESKTOP-7K2Q',
        registeredName: 'DESKTOP-7K2Q',
        hostname: 'DESKTOP-7K2Q',
        online: false,
        lastSeenAt: Date.now() - 3 * HOUR,
        enabledRuntimes: ['pi', 'codex'],
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'windows',
          accounts: WINDOWS_ACCOUNTS,
        },
      },
    ],
    accounts: {
      routing: accountsDefault.resources?.accounts?.routing ?? { connections: [] },
      automaticAccountSwitching: false,
    },
  },
};
