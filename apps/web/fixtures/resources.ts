import {
  claudeCodeThinkingLevels,
  type McpConnectorRecord,
  type ModelSource,
  type ProviderRecord,
} from '@cairn/shared';
import type { FixtureSet, MachineRow, ResourcesContent } from '../src/types/records.js';
import {
  legacyDone,
  legacyReview,
  MACHINE_ID,
  MACHINE_NAME,
  MACHINE_REMOTE_ID,
  MACHINE_REMOTE_NAME,
  r7,
  TEAM_ID,
} from './core.js';
import { signedInRunnerAccounts } from './runner-accounts.js';

const PROVIDER_SOURCE_PI: ModelSource = {
  runtime: 'pi',
  provider: 'r3-gateway',
  providerLabel: 'R3 网关',
  installed: true,
  hostname: MACHINE_NAME,
  models: [
    { id: 'claude-sonnet-5', name: 'Claude Sonnet 5（R3 网关）', thinkingLevels: [] },
    { id: 'claude-opus-4-5', name: 'Claude Opus 4.5（R3 网关）', thinkingLevels: [] },
    { id: 'gpt-5.2', name: 'GPT-5.2（R3 网关）', thinkingLevels: [] },
  ],
};

const PROVIDER_SOURCE_CC: ModelSource = {
  runtime: 'claude-code',
  installed: true,
  hostname: MACHINE_REMOTE_NAME,
  machineId: MACHINE_REMOTE_ID,
  bin: { path: '/home/u/.local/bin/claude', version: '2.1.289' },
  auth: { state: 'logged-in', method: 'oauth_token', provider: 'firstParty' },
  models: [
    { id: 'claude-opus-4-5', name: 'claude-opus-4-5', slot: 'default' },
    { id: 'claude-opus-4-1', name: 'claude-opus-4-1', slot: 'opus' },
    { id: 'claude-sonnet-5', name: 'claude-sonnet-5', slot: 'sonnet' },
    { id: 'claude-haiku-4-5', name: 'claude-haiku-4-5', slot: 'haiku' },
  ].map((model) => ({ ...model, thinkingLevels: claudeCodeThinkingLevels(model.id) })),
};

function fixtureProvider(
  id: string,
  fields: Pick<ProviderRecord, 'providerId' | 'label' | 'baseUrl' | 'api' | 'models'>,
): ProviderRecord {
  return {
    kind: 'custom',
    id,
    authHeader: true,
    compat: { supportsDeveloperRole: false },
    configurationFingerprint: '0'.repeat(32),
    createdBy: 'u-fixture',
    createdAt: r7(9, 0),
    updatedAt: r7(9, 0),
    ...fields,
  };
}

const PROVIDERS: ProviderRecord[] = [
  fixtureProvider('prov-anthropic', {
    providerId: 'anthropic',
    label: 'Anthropic',
    baseUrl: 'https://api.anthropic.com',
    api: 'anthropic-messages',
    models: [{ id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' }],
  }),
  fixtureProvider('prov-relay', {
    providerId: 'r3-gateway',
    label: 'R3 网关',
    baseUrl: 'https://gateway.example.invalid/v1',
    api: 'openai-completions',
    models: [
      { id: 'claude-sonnet-5', name: 'Claude Sonnet 5（R3 网关）' },
      { id: 'claude-opus-4-5', name: 'Claude Opus 4.5（R3 网关）' },
      { id: 'gpt-5.2', name: 'GPT-5.2（R3 网关）' },
    ],
  }),
  fixtureProvider('prov-copilot', {
    providerId: 'github-copilot',
    label: 'GitHub Copilot',
    baseUrl: 'https://api.githubcopilot.com',
    api: 'openai-completions',
    models: [{ id: 'gpt-4o', name: 'gpt-4o' }],
  }),
];

export const RESOURCES: ResourcesContent = {
  skills: [{ name: 'code-review', description: '按团队规范审查改动并给出修改建议' }],
  machines: [
    {
      id: MACHINE_ID,
      kind: 'local',
      displayName: MACHINE_NAME,
      registeredName: MACHINE_NAME,
      hostname: MACHINE_NAME,
      online: true,
      enabledRuntimes: ['pi'],
      runningSteps: 0,
      capabilities: { mcpServers: [], skills: [], accounts: signedInRunnerAccounts(MACHINE_ID) },
    },
    {
      id: MACHINE_REMOTE_ID,
      kind: 'remote',
      displayName: MACHINE_REMOTE_NAME,
      registeredName: MACHINE_REMOTE_NAME,
      hostname: 'mea-workstation',
      online: true,
      enabledRuntimes: ['pi', 'claude-code'],
      runningSteps: 0,
    },
  ],
  providerSources: [PROVIDER_SOURCE_PI, PROVIDER_SOURCE_CC],
  providers: PROVIDERS,
};

export const resourcesDefault: FixtureSet = {
  todos: [legacyReview, legacyDone],
  now: r7(13, 14),
  resources: RESOURCES,
};

export const resourcesMcpLocal: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    localMcp: [
      {
        key: 'local-playwright',
        name: 'playwright',
        transport: 'stdio',
        command: 'npx',
        args: ['@playwright/mcp@latest'],
        url: null,
        envKeys: [],
        sources: [{ machineId: MACHINE_ID, harness: 'opencode' }],
        importable: true,
      },
      {
        key: 'local-browsermcp-mac',
        name: 'browsermcp-mac',
        transport: 'stdio',
        command: 'ssh',
        args: ['-T', 'macbook', 'npx -y @browsermcp/mcp'],
        url: null,
        envKeys: [],
        sources: [{ machineId: MACHINE_ID, harness: 'claude' }],
        importable: false,
      },
    ],
  },
};

export const resourcesSkillsList: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    skills: [
      { name: 'code-review', description: '按团队规范审查改动并给出修改建议' },
      {
        name: 'release-notes',
        description: '按提交历史起草发布说明',
        source: {
          kind: 'github',
          repo: 'acme/agent-skills',
          commit: '4f2c1e9',
          url: 'https://github.com/acme/agent-skills/tree/main/release-notes',
          updateAvailable: true,
          modified: true,
          localChangesUnknown: false,
        },
      },
      { name: 'repo-audit', description: '盘点仓库依赖与许可证' },
    ],
  },
};

export const resourcesCcMissing: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    providerSources: [
      PROVIDER_SOURCE_PI,
      {
        runtime: 'claude-code',
        installed: false,
        hostname: MACHINE_NAME,
        models: [],
        bin: null,
      },
    ],
  },
};

export const resourcesCcBinGone: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    providerSources: [{ ...PROVIDER_SOURCE_CC, bin: null }],
  },
};

export const resourcesCcLegacy: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    providerSources: [{ ...PROVIDER_SOURCE_CC, bin: undefined }],
  },
};

export const resourcesCcNoConfig: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    providerSources: [
      PROVIDER_SOURCE_PI,
      {
        runtime: 'claude-code',
        installed: false,
        hostname: MACHINE_NAME,
        models: [],
        bin: { path: '/home/u/.local/bin/claude', version: '2.1.289' },
      },
    ],
  },
};

export const resourcesCcLoggedOut: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    providerSources: [
      PROVIDER_SOURCE_PI,
      { ...PROVIDER_SOURCE_CC, auth: { state: 'not-logged-in', provider: 'firstParty' } },
    ],
  },
};

const LOGIN_DAY_MS = 24 * 60 * 60 * 1000;

export const machinesMasterDetail: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    machines: [
      {
        id: 'md-omarchy',
        kind: 'local',
        displayName: 'omarchy',
        registeredName: 'omarchy',
        online: true,
        enabledRuntimes: ['pi', 'claude-code'],
        chiefHost: true,
        runningSteps: 1,
        capabilities: {
          mcpServers: ['github', 'linear'],
          skills: ['review', 'ship', 'verify'],
          osPlatform: 'linux',
        },
        claudeLogin: { state: 'ok', expiresAt: Date.now() + 30 * LOGIN_DAY_MS },
        providers: [
          {
            runtime: 'claude-code',
            login: 'logged-in',
            plan: 'Pro',
            version: '2.1.316',
            loginCommand: null,
            enabled: true,
            observedAt: Date.now(),
          },
          {
            runtime: 'codex',
            login: 'logged-out',
            plan: null,
            version: '0.167.0',
            loginCommand: 'codex login',
            enabled: false,
            observedAt: Date.now(),
          },
          {
            runtime: 'pi',
            login: 'unknown',
            plan: null,
            version: '1.4.2',
            loginCommand: null,
            enabled: true,
            observedAt: Date.now(),
          },
        ],
      },
      {
        id: 'md-build-box',
        kind: 'remote',
        displayName: 'build-box',
        registeredName: 'build-box',
        online: true,
        enabledRuntimes: ['pi', 'claude-code'],
        runningSteps: 0,
        capabilities: null,
        claudeLogin: { state: 'expired', expiresAt: Date.now() - 60 * 60 * 1000 },
        providers: [
          {
            runtime: 'claude-code',
            login: 'logged-out',
            plan: null,
            version: '2.1.316',
            loginCommand: 'claude auth login',
            enabled: true,
            observedAt: Date.now(),
          },
        ],
      },
      {
        id: 'md-old-laptop',
        kind: 'remote',
        displayName: 'old-laptop',
        registeredName: 'old-laptop',
        online: false,
        lastSeenAt: Date.now() - 12 * 60_000,
        enabledRuntimes: ['pi'],
        runningSteps: 0,
        capabilities: null,
      },
    ],
  },
};

export const machinesDuplicateNames: FixtureSet = {
  ...machinesMasterDetail,
  resources: {
    ...RESOURCES,
    machines: [
      ...(machinesMasterDetail.resources?.machines ?? []),
      {
        id: 'md-build-box-b7q2',
        kind: 'remote',
        displayName: 'build-box',
        registeredName: 'build-box',
        online: false,
        lastSeenAt: Date.now() - 3 * 60 * 60_000,
        enabledRuntimes: ['pi'],
        runningSteps: 0,
        capabilities: null,
      },
    ],
  },
};

const FLEET_SLOTS = [
  { id: 'claude-sonnet-5-5', name: 'claude-sonnet-5-5', slot: 'default-sonnet' },
  { id: 'claude-haiku-5-5', name: 'claude-haiku-5-5', slot: 'default-haiku' },
];

export const providersFleet: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    machines: [
      {
        id: 'fleet-mac',
        kind: 'local',
        displayName: MACHINE_NAME,
        registeredName: MACHINE_NAME,
        online: true,
        enabledRuntimes: ['pi', 'claude-code'],
        capabilities: { mcpServers: [], skills: [], executor: 'host', osPlatform: 'darwin' },
      },
      {
        id: 'fleet-box',
        kind: 'remote',
        displayName: 'build-box',
        registeredName: 'build-box',
        online: true,
        enabledRuntimes: ['pi', 'claude-code'],
        capabilities: { mcpServers: [], skills: [], executor: 'host', osPlatform: 'linux' },
      },
      {
        id: 'fleet-box-orb',
        kind: 'remote',
        displayName: 'build-box-orb',
        registeredName: 'build-box-orb',
        online: true,
        enabledRuntimes: ['claude-code'],
        capabilities: { mcpServers: [], skills: [], executor: 'host', osPlatform: 'linux' },
      },
      {
        id: 'fleet-old',
        kind: 'remote',
        displayName: 'old-laptop',
        registeredName: 'old-laptop',
        online: false,
        enabledRuntimes: ['pi', 'claude-code'],
      },
      {
        id: 'fleet-new',
        kind: 'remote',
        displayName: 'new-box',
        registeredName: 'new-box',
        online: true,
        enabledRuntimes: ['pi'],
      },
    ],
    providerSources: [
      {
        ...PROVIDER_SOURCE_PI,
        models: [
          ...PROVIDER_SOURCE_PI.models,
          { id: 'claude-opus-4-5', name: 'claude-opus-4-5', liveness: 'dead' },
        ],
      },
      {
        runtime: 'claude-code',
        installed: true,
        hostname: MACHINE_NAME,
        machineId: 'fleet-mac',
        bin: { path: '/Users/u/.local/bin/claude', version: '2.1.316' },
        auth: { state: 'logged-in', method: 'oauth_token', provider: 'firstParty' },
        models: FLEET_SLOTS,
      },
      {
        runtime: 'claude-code',
        installed: true,
        hostname: 'build-box',
        machineId: 'fleet-box',
        bin: { path: '/home/u/.local/bin/claude', version: '2.1.316' },
        auth: { state: 'logged-in', method: 'oauth_token', provider: 'firstParty' },
        models: FLEET_SLOTS,
      },
      {
        runtime: 'claude-code',
        installed: true,
        hostname: 'build-box',
        machineId: 'fleet-box-orb',
        bin: { path: '/home/u/.local/bin/claude', version: '2.1.316' },
        auth: { state: 'not-logged-in', provider: 'firstParty' },
        models: FLEET_SLOTS,
      },
      {
        runtime: 'claude-code',
        installed: true,
        hostname: 'DESKTOP-OLD',
        machineId: 'fleet-old',
        bin: { path: '/home/u/.local/bin/claude', version: '2.1.285' },
        auth: { state: 'logged-in', method: 'oauth_token', provider: 'firstParty' },
        models: [
          { id: 'glm-5.3', name: 'glm-5.3', slot: 'default-opus' },
          { id: 'deepseek-v4-pro', name: 'deepseek-v4-pro', slot: 'default' },
        ],
      },
    ],
  },
};

export const providersEmpty: FixtureSet = {
  ...resourcesDefault,
  resources: { ...RESOURCES, providers: [], providerSources: [PROVIDER_SOURCE_PI] },
};

const connector = (
  id: string,
  fields: Pick<
    McpConnectorRecord,
    'slug' | 'label' | 'catalogId' | 'url' | 'headerNames' | 'status' | 'authKind'
  > &
    Partial<McpConnectorRecord>,
): McpConnectorRecord => ({
  id,
  teamId: TEAM_ID,
  transport: 'http',
  account: null,
  statusReason: null,
  toolCount: null,
  checkedAt: r7(13, 10),
  createdAt: r7(9, 0),
  updatedAt: r7(13, 10),
  ...fields,
});

const MCP_CONNECTORS: McpConnectorRecord[] = [
  connector('mcp-github', {
    slug: 'github',
    label: 'GitHub',
    catalogId: 'github',
    url: 'https://api.githubcopilot.com/mcp/',
    headerNames: ['Authorization', 'X-MCP-Readonly'],
    authKind: 'static',
    status: 'connected',
    toolCount: 41,
  }),
  connector('mcp-context7', {
    slug: 'context7',
    label: 'Context7',
    catalogId: 'context7',
    url: 'https://mcp.context7.com/mcp',
    headerNames: [],
    authKind: 'none',
    status: 'connected',
    toolCount: 2,
  }),
  connector('mcp-cloudflare', {
    slug: 'cloudflare',
    label: 'Cloudflare',
    catalogId: 'cloudflare',
    url: 'https://mcp.cloudflare.com/mcp',
    headerNames: [],
    authKind: 'oauth',
    status: 'needs_auth',
    statusReason: 'refresh_rejected',
  }),
  connector('mcp-wiki', {
    slug: 'team-wiki',
    label: '团队知识库',
    catalogId: null,
    url: 'https://wiki.example.com/mcp',
    headerNames: ['Authorization'],
    authKind: 'static',
    status: 'error',
    statusReason: 'timeout',
  }),
];

export const resourcesMcpConnectors: FixtureSet = {
  ...resourcesDefault,
  resources: { ...RESOURCES, mcpConnectors: MCP_CONNECTORS },
};

export const resourcesMcpConnectGithub: FixtureSet = {
  ...resourcesDefault,
  resources: { ...RESOURCES, mcpConnectors: MCP_CONNECTORS.slice(1) },
  ui: { mcpDialog: { kind: 'catalog', catalogId: 'github' } },
};

export const resourcesMcpAddServer: FixtureSet = {
  ...resourcesMcpConnectors,
  ui: { mcpDialog: { kind: 'custom' } },
};

export const resourcesMcpManageNeedsAuth: FixtureSet = {
  ...resourcesMcpConnectors,
  ui: { mcpDialog: { kind: 'manage', connectorId: 'mcp-cloudflare' } },
};

export const resourcesMcpAuthorizing: FixtureSet = {
  ...resourcesMcpConnectors,
  ui: { mcpDialog: { kind: 'authorizing', catalogId: 'notion' } },
};

export const resourcesMcpConfirmHost: FixtureSet = {
  ...resourcesMcpConnectors,
  ui: {
    mcpDialog: { kind: 'confirm', name: '团队知识库', host: 'auth.wiki.example.com' },
  },
};

export const resourcesMcpOAuthDenied: FixtureSet = {
  ...resourcesMcpConnectors,
  ui: { mcpDialog: { kind: 'landing', reason: 'denied', name: 'Linear' } },
};

const GITHUB_APP_CONNECTOR = connector('mcp-github-app', {
  slug: 'github',
  label: 'GitHub',
  catalogId: 'github',
  url: 'https://api.githubcopilot.com/mcp/',
  headerNames: [],
  authKind: 'github-app',
  account: 'lin-wei',
  status: 'connected',
  toolCount: 41,
});

const GITHUB_APP_READY = {
  available: true,
  installUrl: 'https://github.com/apps/cairn-app/installations/new',
  connectionReady: true,
};

const githubDevice = (
  step: import('../src/types/records.js').GithubDeviceFixtureStep,
  connected: boolean,
): FixtureSet => ({
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    githubConnector: GITHUB_APP_READY,
    mcpConnectors: connected
      ? [GITHUB_APP_CONNECTOR, ...MCP_CONNECTORS.slice(1)]
      : MCP_CONNECTORS.slice(1),
  },
  ui: { mcpDialog: { kind: 'github-device', step } },
});

export const resourcesMcpGithubDeviceCode = githubDevice('code', false);
export const resourcesMcpGithubDeviceDenied = githubDevice('denied', false);
export const resourcesMcpGithubDeviceExpired = githubDevice('expired', false);
export const resourcesMcpGithubDeviceRepos = githubDevice('repos', true);
export const resourcesMcpGithubDeviceReposMissing = githubDevice('repos-missing', true);
export const resourcesMcpGithubDeviceReconnect = githubDevice('reconnect', true);

export const resourcesMcpGithubConnected: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    githubConnector: GITHUB_APP_READY,
    mcpConnectors: [GITHUB_APP_CONNECTOR, ...MCP_CONNECTORS.slice(1)],
  },
};

export const resourcesMcpGithubManage: FixtureSet = {
  ...resourcesMcpGithubConnected,
  ui: { mcpDialog: { kind: 'manage', connectorId: 'mcp-github-app' } },
};

type OwnMacCapabilities = NonNullable<MachineRow['capabilities']>;

const OWN_MAC_READY: OwnMacCapabilities = {
  mcpServers: [],
  skills: [],
  osPlatform: 'darwin',
  machineTools: [
    {
      name: 'browser_navigate',
      description: 'Open a URL in the machine browser.',
      inputSchema: { type: 'object' },
      ready: true,
    },
  ],
  hostPermissions: { accessibility: 'granted', automation: 'unknown', screenRecording: 'granted' },
};

function ownMac(
  id: string,
  name: string,
  patch: Partial<MachineRow>,
  capabilities: Partial<OwnMacCapabilities> = {},
): MachineRow {
  return {
    id,
    kind: 'local',
    displayName: name,
    registeredName: name,
    online: true,
    enabledRuntimes: ['pi'],
    runningSteps: 0,
    ...patch,
    capabilities: { ...OWN_MAC_READY, ...capabilities },
  };
}

export const ownComputerStates: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    machines: [
      ownMac('oc-cli', 'cli-mac', {}, { machineTools: [] }),
      ownMac(
        'oc-no-ax',
        'no-access-mac',
        {},
        {
          hostPermissions: {
            accessibility: 'denied',
            automation: 'unknown',
            screenRecording: 'denied',
          },
        },
      ),
      ownMac(
        'oc-no-screen',
        'no-screen-mac',
        {},
        {
          hostPermissions: {
            accessibility: 'granted',
            automation: 'unknown',
            screenRecording: 'denied',
          },
        },
      ),
      ownMac('oc-ready', 'macbook-pro', {}),
    ],
  },
};

export const runnersOrder: FixtureSet = {
  ...resourcesDefault,
  resources: {
    ...RESOURCES,
    machines: [
      {
        id: 'ro-local',
        kind: 'local',
        displayName: 'studio-mac.local',
        registeredName: 'studio-mac.local',
        hostname: 'studio-mac.local',
        online: true,
        enabledRuntimes: ['pi', 'claude-code'],
        capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
      },
      {
        id: 'ro-offline-mac',
        kind: 'remote',
        displayName: 'travel-mac',
        registeredName: 'travel-mac',
        hostname: 'travel-mac.local',
        online: false,
        enabledRuntimes: ['pi'],
        capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
      },
      {
        id: 'ro-mini',
        kind: 'remote',
        displayName: 'mac-mini',
        registeredName: 'mac-mini',
        hostname: 'mac-mini.local',
        online: true,
        isDefault: true,
        enabledRuntimes: ['pi', 'claude-code'],
        capabilities: { mcpServers: [], skills: [], osPlatform: 'darwin' },
      },
      {
        id: 'ro-linux',
        kind: 'remote',
        displayName: 'build-linux',
        registeredName: 'build-linux',
        hostname: 'build-linux',
        online: true,
        acceptsAutoDispatch: false,
        enabledRuntimes: ['pi'],
        capabilities: { mcpServers: [], skills: [], osPlatform: 'linux' },
      },
      {
        id: 'ro-offline',
        kind: 'remote',
        displayName: 'old-laptop',
        registeredName: 'old-laptop',
        online: false,
        enabledRuntimes: ['pi'],
        capabilities: { mcpServers: [], skills: [], osPlatform: 'linux' },
      },
    ],
  },
};
