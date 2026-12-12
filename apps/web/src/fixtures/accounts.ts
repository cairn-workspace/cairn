import { DEFAULT_DEVIN_MODELS, type ModelSource, type RoutingRuleRecord } from '@cairn/shared';
import type { MachineWithProviders } from '../api/claude-accounts.js';
import type { ModelRouting } from '../api/model-routing-types.js';
import { MACHINE_ID, MACHINE_NAME, MACHINE_REMOTE_ID, MACHINE_REMOTE_NAME, r7 } from './core.js';
import type { FixtureSet } from './records.js';
import { RESOURCES, resourcesDefault } from './resources.js';

export interface AccountsContent {
  routing: ModelRouting;
}

const NOW = r7(13, 14);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const PROVIDER_MACHINES: MachineWithProviders[] = [
  {
    id: MACHINE_REMOTE_ID,
    name: MACHINE_REMOTE_NAME,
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
    name: MACHINE_NAME,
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
