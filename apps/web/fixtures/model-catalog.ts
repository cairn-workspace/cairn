import type {
  MachineAccountEntry,
  MachineVendorAccounts,
  ModelSource,
  ProviderRecord,
  TeamRoutingSettings,
  TopModel,
} from '@cairn/shared';
import type { MachineRow, ResourcesContent } from '../src/types/records.js';
import { r7 } from './core.js';

const NOW = r7(13, 14);

const signedIn = (id: string, label: string, plan?: string): MachineAccountEntry => ({
  id,
  label,
  identity: label,
  ...(plan === undefined ? {} : { plan }),
  state: 'signed-in',
  paused: false,
});

const slot = (account: MachineAccountEntry): MachineVendorAccounts => ({
  activeAccountId: account.id,
  accounts: [account],
});

const apiKeyProvider = (
  id: string,
  providerId: string,
  label: string,
  baseUrl: string,
  api: ProviderRecord['api'],
  models: { id: string; name: string }[],
): ProviderRecord => ({
  kind: 'custom',
  id,
  providerId,
  label,
  baseUrl,
  api,
  authHeader: true,
  compat: { supportsDeveloperRole: false },
  configurationFingerprint: '2'.repeat(32),
  models,
  createdBy: 'u-fixture',
  createdAt: NOW,
  updatedAt: NOW,
});

const PROVIDERS: ProviderRecord[] = [
  apiKeyProvider(
    'prov-anthropic-ultra',
    'anthropic-ultra',
    'anthropic-ultra',
    'https://api.anthropic.com',
    'anthropic-messages',
    [
      { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
      { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
  ),
  apiKeyProvider(
    'prov-devin-subscription',
    'devin',
    'Devin 订阅',
    'https://api.cognition.ai/v1',
    'openai-completions',
    [
      { id: 'swe-2-high', name: 'SWE 2 High' },
      { id: 'swe-2-flash-medium', name: 'SWE 2 Flash' },
    ],
  ),
  apiKeyProvider(
    'prov-opencode-go',
    'opencode-go',
    'OpenCode Go',
    'https://opencode.ai/inference/go/openai/v1',
    'openai-completions',
    [
      { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
      { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
      { id: 'iceman-contributor-free', name: 'Iceman Contributor' },
    ],
  ),
];

const PROVIDER_ORDER = [
  'account:claude',
  'account:codex',
  'account:devin',
  'account:opencode',
  'account:antigravity',
  'account:xai',
  'account:copilot',
  'provider:prov-anthropic-ultra',
  'provider:prov-opencode-go',
  'provider:prov-devin-subscription',
];

const MACHINES: MachineRow[] = [
  {
    id: 'm-catalog-tw-dev',
    kind: 'local',
    displayName: 'tw-dev',
    registeredName: 'tw-dev',
    hostname: 'tw-dev',
    online: true,
    isDefault: true,
    lastSeenAt: NOW,
    enabledRuntimes: [
      'pi',
      'claude-code',
      'codex',
      'devin',
      'opencode',
      'antigravity',
      'codebuddy',
    ],
    capabilities: {
      mcpServers: ['cairn'],
      skills: [],
      osPlatform: 'linux',
      accounts: {
        claude: slot(signedIn('acct-claude', 'owner@example.com', 'Max')),
        codex: slot(signedIn('acct-codex', 'owner@example.com', 'plus')),
        devin: slot(signedIn('acct-devin', 'owner@example.com', 'Free')),
        opencode: slot(signedIn('acct-opencode', 'owner@example.com', 'OpenCode Console')),
        antigravity: slot(signedIn('acct-antigravity', 'owner@example.com', 'Google AI Ultra')),
        codebuddy: slot(signedIn('acct-codebuddy', 'CodeBuddy')),
      },
    },
  },
];

const source = (
  runtime: ModelSource['runtime'],
  provider: string,
  providerLabel: string,
  models: ModelSource['models'],
): ModelSource => ({
  runtime,
  provider,
  providerLabel,
  installed: true,
  runnable: true,
  hostname: 'tw-dev',
  models,
});

const SOURCES: ModelSource[] = [
  source('antigravity', 'antigravity', 'Antigravity', [
    {
      id: 'gemini-4-hydrogen',
      name: 'Gemini 4 Hydrogen',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    },
    // The CLI declares no effort levels for the orchestrator models.
    { id: 'gemini-pro-orchestrator-neon', name: 'Orchestrator (Neon)', thinkingLevels: [] },
    {
      id: 'gemini-4-neon',
      name: 'Gemini 4 Neon',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh'],
    },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', thinkingLevels: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', thinkingLevels: ['low', 'medium', 'high'] },
  ]),
  source('claude-code', 'claude', 'Claude Code', [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { id: 'claude-fable-5-1', name: 'Fable 5.1' },
  ]),
  source('codex', 'codex', 'Codex', [
    {
      id: 'gpt-6.3-astra',
      name: 'GPT-6.3-Astra',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-6.2-sol',
      name: 'GPT-6.2-Sol',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
    {
      id: 'gpt-6.1-terra',
      name: 'GPT-6.1 Terra',
      thinkingLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    },
  ]),
  source('devin', 'devin', 'Devin', [
    { id: 'swe-2', name: 'SWE 2' },
    { id: 'swe-2-flash', name: 'SWE 2 Flash' },
    { id: 'swe-1-6-slow', name: 'SWE 1.6 Slow' },
  ]),
  source('opencode', 'opencode', 'OpenCode', [
    { id: 'deepseek/deepseek-flash', name: 'DeepSeek Flash' },
    { id: 'opencode/big-pickle', name: 'Big Pickle' },
    { id: 'opencode/claude-opus-5', name: 'Claude Opus 5' },
    { id: 'opencode/nemotron-3.5-super-vl-free', name: 'Nemotron 3.5 Super VL Free' },
    { id: 'github-copilot/mai-code-2', name: 'MAI Code 2' },
    { id: 'opencode-go/longcat-2.5', name: 'LongCat-2.5' },
  ]),
  source('codebuddy', 'codebuddy', 'CodeBuddy', [
    { id: 'hy4std', name: 'Hy4' },
    // The CLI declares ["high"] only for the subscription Hy4 flash.
    { id: 'hy4flash-free', name: 'Hy4 flash Free' },
    { id: 'hy4flash', name: 'Hy4 flash', thinkingLevels: ['high'] },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek-V4.1-Flash' },
    { id: 'glm-5.4', name: 'GLM-5.4' },
    { id: 'step-5', name: 'Step-5' },
  ]),
  source('minimax-code', 'minimax-code', 'MiniMax Code', [
    { id: 'minimax/MiniMax-M4', name: 'M4' },
    { id: 'minimax/MiniMax-M3.1-Flash', name: 'M3.1-Flash' },
  ]),
  source('pi', 'anthropic-ultra', 'anthropic-ultra', [
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
  ]),
  source('pi', 'opencode-go', 'OpenCode Go', [
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    {
      id: 'deepseek-v4.1-flash',
      name: 'DeepSeek V4.1 Flash',
      thinkingLevels: ['low', 'high', 'max'],
    },
    { id: 'iceman-contributor-free', name: 'Iceman Contributor' },
  ]),
];

const TOP_MODELS: TopModel[] = [
  { provider: 'antigravity', modelId: 'gemini-pro-orchestrator-neon', thinkingLevel: null },
  { provider: 'antigravity', modelId: 'gemini-4-neon', thinkingLevel: 'high' },
  { provider: 'opencode-go', modelId: 'deepseek-v4.1-flash', thinkingLevel: null },
  { provider: 'antigravity', modelId: 'gemini-4-hydrogen', thinkingLevel: null },
  { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: null },
  { provider: 'opencode-go', modelId: 'iceman-contributor-free', thinkingLevel: null },
  { provider: 'codebuddy', modelId: 'hy4flash', thinkingLevel: null },
  { provider: 'codex', modelId: 'gpt-6.3-astra', thinkingLevel: null },
  { provider: 'opencode', modelId: 'deepseek/deepseek-flash', thinkingLevel: null },
];

const ROUTING_SETTINGS: TeamRoutingSettings = {
  rules: [
    {
      id: 'rule-coordinator',
      teamId: 't1',
      use: 'coordinator',
      provider: 'antigravity',
      modelId: 'gemini-4-hydrogen',
      thinkingLevel: 'high',
      machineId: null,
      requiredCapabilities: null,
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  policies: [
    {
      id: 'policy-review',
      teamId: 't1',
      use: 'review',
      tools: [],
      skillsAllowlist: null,
      defaultSkill: null,
      secrets: [],
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    },
    {
      id: 'policy-session',
      teamId: 't1',
      use: 'session',
      tools: ['推送分支'],
      skillsAllowlist: null,
      defaultSkill: null,
      secrets: [],
      seededFromAgentId: null,
      createdAt: 1,
      updatedAt: 1,
    },
  ],
  ruleIssues: [],
};

export const MODEL_CATALOG_RESOURCES = {
  providers: PROVIDERS,
  providerOrder: PROVIDER_ORDER,
  machines: MACHINES,
  providerSources: SOURCES,
  topModels: TOP_MODELS,
  routingSettings: ROUTING_SETTINGS,
  accounts: {
    routing: { connections: [] },
    serverAccounts: {
      xai: { activeAccountId: null, accounts: [] },
      copilot: { activeAccountId: null, accounts: [] },
    },
  },
} satisfies Partial<ResourcesContent>;
