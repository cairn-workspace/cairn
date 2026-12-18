import {
  DEFAULT_DEVIN_MODELS,
  type MachineAccountsCapabilities,
  type ModelSource,
  type ProviderRecord,
  type RoutingRuleRecord,
} from '@cairn/shared';
import type { MachineWithProviders } from '../api/claude-accounts.js';
import type { ModelRouting } from '../api/model-routing-types.js';
import { MACHINE_ID, MACHINE_NAME, MACHINE_REMOTE_ID, MACHINE_REMOTE_NAME, r7 } from './core.js';
import type { FixtureSet } from './records.js';
import { RESOURCES, resourcesDefault } from './resources.js';

export interface AccountsContent {
  routing: ModelRouting;
  serverAccounts?: MachineAccountsCapabilities;
  automaticAccountSwitching?: boolean;
}

const NOW = r7(13, 14);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PROVIDER_MACHINES: MachineWithProviders[] = [
  {
    id: MACHINE_REMOTE_ID,
    displayName: MACHINE_REMOTE_NAME,
    online: true,
    enabledRuntimes: ['pi', 'claude-code'],
    providers: [
      {
        runtime: 'claude-code',
        login: 'logged-in',
        plan: 'Max',
        version: '2.1.289',
        loginCommand: null,
        enabled: true,
        observedAt: NOW - MINUTE,
      },
      {
        runtime: 'codex',
        login: 'logged-in',
        plan: 'ChatGPT Pro',
        version: '0.98.0',
        loginCommand: null,
        enabled: true,
        observedAt: NOW - MINUTE,
      },
      {
        runtime: 'pi',
        login: 'unknown',
        plan: null,
        version: '0.9.3',
        loginCommand: null,
        enabled: true,
        observedAt: NOW - MINUTE,
      },
    ],
  },
  {
    id: MACHINE_ID,
    displayName: MACHINE_NAME,
    online: false,
    enabledRuntimes: ['pi'],
    providers: [
      {
        runtime: 'claude-code',
        login: 'logged-out',
        plan: null,
        version: '2.1.280',
        loginCommand: 'claude /login',
        enabled: false,
        observedAt: NOW - 2 * HOUR,
      },
      {
        runtime: 'codex',
        login: 'logged-out',
        plan: null,
        version: '0.97.2',
        loginCommand: 'codex login',
        enabled: false,
        observedAt: NOW - 2 * HOUR,
      },
      {
        runtime: 'pi',
        login: 'unknown',
        plan: null,
        version: '0.9.3',
        loginCommand: null,
        enabled: true,
        observedAt: NOW - 2 * HOUR,
      },
    ],
  },
];

const ACCOUNT_ROUTING: ModelRouting = {
  connections: [
    {
      id: 'prov-copilot',
      vendor: 'openai',
      kind: 'api-key',
      models: ['gpt-4o'],
      available: false,
    },
  ],
};

const routingRule = (
  use: RoutingRuleRecord['use'],
  provider: string,
  modelId: string,
  thinkingLevel: string | null,
): RoutingRuleRecord => ({
  id: `rule-${use}`,
  teamId: 't1',
  use,
  provider,
  modelId,
  thinkingLevel,
  machineId: null,
  requiredCapabilities: null,
  seededFromAgentId: null,
  createdAt: NOW - DAY,
  updatedAt: NOW - DAY,
});

const DEVIN_SOURCE: ModelSource = {
  runtime: 'devin',
  installed: true,
  hostname: MACHINE_REMOTE_NAME,
  machineId: MACHINE_REMOTE_ID,
  models: [...DEFAULT_DEVIN_MODELS],
};

export const accountsDefault: FixtureSet = {
  ...resourcesDefault,
  now: NOW,
  resources: {
    ...RESOURCES,
    providerSources: [
      ...RESOURCES.providerSources.map((source) =>
        source.runtime === 'pi'
          ? { ...source, provider: 'r3-gateway', providerLabel: 'R3 网关' }
          : source,
      ),
      DEVIN_SOURCE,
    ],
    routingSettings: {
      rules: [
        routingRule('coordinator', 'claude-code', 'claude-sonnet-5', 'high'),
        routingRule('session', 'r3-gateway', 'gpt-5.2', 'medium'),
        routingRule('review', 'r3-gateway', 'claude-opus-4-5', 'high'),
      ],
      policies: [],
    },
    machines: RESOURCES.machines.map((machine) => {
      const providers = PROVIDER_MACHINES.find((m) => m.id === machine.id)?.providers;
      return providers === undefined ? machine : { ...machine, providers };
    }),
    accounts: { routing: ACCOUNT_ROUTING },
  },
};

export const accountsNoRunner: FixtureSet = {
  ...accountsDefault,
  resources: accountsDefault.resources && {
    ...accountsDefault.resources,
    providerSources: accountsDefault.resources.providerSources.filter(
      (source) => source.runtime === 'pi',
    ),
  },
};

export const accountsEmpty: FixtureSet = {
  ...resourcesDefault,
  now: NOW,
  resources: {
    ...RESOURCES,
    accounts: { routing: { connections: [] } },
  },
};

function apiKeyFallbackProvider(
  id: string,
  providerId: string,
  label: string,
  baseUrl: string,
  api: ProviderRecord['api'],
  models: { id: string; name: string }[],
): ProviderRecord {
  return {
    kind: 'custom',
    id,
    providerId,
    label,
    baseUrl,
    api,
    authHeader: true,
    compat: { supportsDeveloperRole: false },
    configurationFingerprint: '1'.repeat(32),
    models,
    createdBy: 'u-fixture',
    createdAt: NOW - DAY,
    updatedAt: NOW - DAY,
  };
}

export const accountsMultiHarnessDemo: FixtureSet = {
  ...accountsDefault,
  resources: {
    ...RESOURCES,
    providers: [
      ...(RESOURCES.providers ?? []),
      apiKeyFallbackProvider(
        'prov-gemini-aistudio',
        'gemini',
        'Google AI Studio',
        'https://generativelanguage.googleapis.com/v1beta',
        'openai-completions',
        [
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon' },
          { id: 'gemini-4-live', name: 'Gemini 4 Live' },
        ],
      ),
      apiKeyFallbackProvider(
        'prov-anthropic-ultra',
        'anthropic-ultra',
        'Anthropic API Key',
        'https://api.anthropic.com',
        'anthropic-messages',
        [{ id: 'claude-opus-5-5', name: 'Claude Opus 5.5' }],
      ),
      apiKeyFallbackProvider(
        'prov-opencode-go',
        'opencode-go',
        'OpenCode Go (API Key)',
        'https://opencode.ai/inference/go/openai/v1',
        'openai-completions',
        [{ id: 'iceman-contributor-free', name: 'Iceman Contributor' }],
      ),
      apiKeyFallbackProvider(
        'prov-devin-key',
        'devin',
        'Devin API Key',
        'https://api.cognition.ai/v1',
        'openai-completions',
        [{ id: 'swe-2-1-xhigh', name: 'Devin SWE 2.1' }],
      ),
    ],
    machines: [
      {
        id: 'm-tw-dev',
        kind: 'local',
        displayName: 'tw-dev',
        registeredName: 'tw-dev',
        hostname: 'tw-dev',
        online: true,
        isDefault: true,
        enabledRuntimes: ['pi', 'claude-code', 'antigravity', 'codex', 'opencode', 'devin'],
        capabilities: {
          mcpServers: ['cairn'],
          skills: ['antigravity-guide'],
          osPlatform: 'linux',
          accounts: {
            antigravity: {
              activeAccountId: 'acct-tw-ag-1',
              accounts: [
                {
                  id: 'acct-tw-ag-1',
                  label: 'xmon267@gmail.com',
                  identity: 'xmon267@gmail.com',
                  plan: 'Google AI Ultra',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 2 * MINUTE,
                    windows: [
                      {
                        name: 'gemini-5h',
                        id: 'gemini-5h',
                        durationMs: 5 * HOUR,
                        usedPercent: 18,
                        resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
                      },
                      {
                        name: 'gemini-weekly',
                        id: 'gemini-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 12.7,
                        resetsAt: new Date(NOW + 5 * DAY).toISOString(),
                      },
                      {
                        name: '3p-weekly',
                        id: '3p-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 75.2,
                        resetsAt: new Date(NOW + 5 * DAY).toISOString(),
                      },
                    ],
                  },
                },
                {
                  id: 'acct-tw-ag-2',
                  label: 'ian.dogfood@gmail.com',
                  identity: 'ian.dogfood@gmail.com',
                  plan: 'Google AI Ultra',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 2 * MINUTE,
                    windows: [
                      {
                        name: 'gemini-5h',
                        id: 'gemini-5h',
                        durationMs: 5 * HOUR,
                        usedPercent: 0,
                        resetsAt: new Date(NOW + 5 * HOUR).toISOString(),
                      },
                      {
                        name: 'gemini-weekly',
                        id: 'gemini-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 4,
                        resetsAt: new Date(NOW + 6 * DAY).toISOString(),
                      },
                      {
                        name: '3p-weekly',
                        id: '3p-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 0,
                        resetsAt: new Date(NOW + 6 * DAY).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
            claude: {
              activeAccountId: 'acct-tw-cc-2',
              accounts: [
                {
                  id: 'acct-tw-cc-1',
                  label: 'xiechimon@outlook.com',
                  identity: 'xiechimon@outlook.com',
                  plan: 'Claude Max',
                  state: 'limited',
                  limitedUntil: NOW + 3 * HOUR + 20 * MINUTE,
                  paused: false,
                  usage: {
                    updatedAt: NOW - MINUTE,
                    windows: [
                      {
                        name: 'five_hour',
                        id: 'five_hour',
                        durationMs: 5 * HOUR,
                        usedPercent: 100,
                        resetsAt: new Date(NOW + 3 * HOUR + 20 * MINUTE).toISOString(),
                      },
                      {
                        name: 'seven_day',
                        id: 'seven_day',
                        durationMs: 7 * DAY,
                        usedPercent: 84,
                        resetsAt: new Date(NOW + 3 * DAY).toISOString(),
                      },
                    ],
                  },
                },
                {
                  id: 'acct-tw-cc-2',
                  label: 'ian-backup@company.com',
                  identity: 'ian-backup@company.com',
                  plan: 'Claude Pro',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - MINUTE,
                    windows: [
                      {
                        name: 'five_hour',
                        id: 'five_hour',
                        durationMs: 5 * HOUR,
                        usedPercent: 12,
                        resetsAt: new Date(NOW + 4 * HOUR).toISOString(),
                      },
                      {
                        name: 'seven_day',
                        id: 'seven_day',
                        durationMs: 7 * DAY,
                        usedPercent: 21,
                        resetsAt: new Date(NOW + 5 * DAY).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
            codex: {
              activeAccountId: 'acct-tw-cx-1',
              accounts: [
                {
                  id: 'acct-tw-cx-1',
                  label: 'xmon345@gmail.com',
                  identity: 'xmon345@gmail.com',
                  plan: 'ChatGPT Plus',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 4 * MINUTE,
                    windows: [
                      {
                        name: 'five_hour',
                        id: 'five_hour',
                        durationMs: 5 * HOUR,
                        usedPercent: 34,
                        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
            devin: {
              activeAccountId: 'acct-tw-dv-1',
              accounts: [
                {
                  id: 'acct-tw-dv-1',
                  label: 'xiechimon@qq.com',
                  identity: 'xiechimon@qq.com',
                  plan: 'Devin Teams',
                  state: 'signed-in',
                  paused: false,
                },
              ],
            },
            opencode: {
              activeAccountId: 'acct-tw-oc-1',
              accounts: [
                {
                  id: 'acct-tw-oc-1',
                  label: 'xiechimon@qq.com',
                  identity: 'xiechimon@qq.com',
                  plan: 'OpenCode Console',
                  state: 'signed-in',
                  paused: false,
                },
              ],
            },
          },
        },
      },
      {
        id: 'm-mac-mini',
        kind: 'remote',
        displayName: 'Mac mini',
        registeredName: 'Mac mini',
        hostname: 'mac-mini',
        online: true,
        enabledRuntimes: ['pi', 'claude-code', 'antigravity', 'codex'],
        capabilities: {
          mcpServers: ['cairn'],
          skills: ['antigravity-guide'],
          osPlatform: 'darwin',
          accounts: {
            antigravity: {
              activeAccountId: 'acct-mini-ag-1',
              accounts: [
                {
                  id: 'acct-mini-ag-1',
                  label: 'xmon235@gmail.com',
                  identity: 'xmon235@gmail.com',
                  plan: 'Google AI Ultra',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 3 * MINUTE,
                    windows: [
                      {
                        name: 'gemini-5h',
                        id: 'gemini-5h',
                        durationMs: 5 * HOUR,
                        usedPercent: 41,
                        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
                      },
                      {
                        name: 'gemini-weekly',
                        id: 'gemini-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 29,
                        resetsAt: new Date(NOW + 4 * DAY).toISOString(),
                      },
                      {
                        name: '3p-weekly',
                        id: '3p-weekly',
                        durationMs: 7 * DAY,
                        usedPercent: 91,
                        resetsAt: new Date(NOW + 4 * DAY).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
            claude: {
              activeAccountId: 'acct-mini-cc-1',
              accounts: [
                {
                  id: 'acct-mini-cc-1',
                  label: 'mini-claude@example.com',
                  identity: 'mini-claude@example.com',
                  plan: 'Claude Max',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 3 * MINUTE,
                    windows: [
                      {
                        name: 'five_hour',
                        id: 'five_hour',
                        durationMs: 5 * HOUR,
                        usedPercent: 22,
                        resetsAt: new Date(NOW + 3 * HOUR).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
      {
        id: 'm-macbook-air',
        kind: 'remote',
        displayName: "xmon's MacBook Air",
        registeredName: "xmon's MacBook Air",
        hostname: 'xmonsMac-3574.local',
        online: true,
        enabledRuntimes: ['pi', 'claude-code', 'codex'],
        capabilities: {
          mcpServers: ['cairn'],
          skills: [],
          osPlatform: 'darwin',
          accounts: {
            claude: {
              activeAccountId: 'acct-mba-cc-1',
              accounts: [
                {
                  id: 'acct-mba-cc-1',
                  label: 'xiechimon@outlook.com',
                  identity: 'xiechimon@outlook.com',
                  state: 'signed-out',
                  paused: false,
                },
              ],
            },
            codex: {
              activeAccountId: 'acct-mba-cx-1',
              accounts: [
                {
                  id: 'acct-mba-cx-1',
                  label: 'xmon345@gmail.com',
                  identity: 'xmon345@gmail.com',
                  plan: 'ChatGPT Plus',
                  state: 'signed-in',
                  paused: false,
                  usage: {
                    updatedAt: NOW - 9 * MINUTE,
                    windows: [
                      {
                        name: 'five_hour',
                        id: 'five_hour',
                        durationMs: 5 * HOUR,
                        usedPercent: 31,
                        resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
                      },
                    ],
                  },
                },
              ],
            },
          },
        },
      },
    ],
    routingSettings: accountsDefault.resources?.routingSettings,
    accounts: {
      routing: ACCOUNT_ROUTING,
      automaticAccountSwitching: true,
      serverAccounts: {
        claude: { activeAccountId: null, accounts: [] },
      },
    },
  },
};
