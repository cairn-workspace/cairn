import { z } from 'zod';
import { modelOptionDetailSchema } from '../models/fast-mode.js';
import { ACCOUNT_VENDORS, type AccountVendor, isAccountVendor } from '../models/runner-accounts.js';
import { thinkingLevelSchema } from '../models/thinking-levels.js';
import { isAcpProviderId } from '../protocol/acp-wire.js';
import { type HarnessRuntime, harnessRuntimeSchema } from '../protocol/stream.js';
import { oarRuntimeInstallProgressSchema } from './oar-install-progress.js';

export type OarManagedHarnessRuntime = Exclude<HarnessRuntime, 'acp'>;

export const REPO_INSTRUCTION_FILENAMES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'] as const;
export type RepoInstructionFilename = (typeof REPO_INSTRUCTION_FILENAMES)[number];

const NATIVE_CLAUDE: readonly RepoInstructionFilename[] = Object.freeze(['CLAUDE.md']);
const NATIVE_AGENTS: readonly RepoInstructionFilename[] = Object.freeze(['AGENTS.md']);
const NATIVE_AGENTS_CLAUDE = Object.freeze(['AGENTS.md', 'CLAUDE.md'] as const);
const NATIVE_GEMINI_AGENTS = Object.freeze(['GEMINI.md', 'AGENTS.md'] as const);
const NATIVE_NONE: readonly RepoInstructionFilename[] = Object.freeze([]);

export const HARNESS_CREDENTIAL_STORAGE_MODES = [
  'directory_isolated',
  'vault_hotswap',
  'api_key_pool',
] as const;
export type HarnessCredentialStorageMode = (typeof HARNESS_CREDENTIAL_STORAGE_MODES)[number];

export const HARNESS_MCP_LOADING_TIERS = [
  'native_always_load',
  'native_lazy_list',
  'eager_needs_search',
] as const;
export type HarnessMcpLoadingTier = (typeof HARNESS_MCP_LOADING_TIERS)[number];

export interface OarHarnessDescriptor {
  readonly id: HarnessRuntime;
  readonly label: string;
  readonly cliCommand: string | null;
  readonly executionEnvironment: 'host-local';
  readonly isolatesConfigDir: false;
  readonly supportsModelSelection: boolean;
  readonly credentialStorage: HarnessCredentialStorageMode;
  readonly nativeInstructionFiles: readonly RepoInstructionFilename[];
  readonly mcpLoadingTier: HarnessMcpLoadingTier;
  readonly community?: true;
}

export const OAR_HARNESS_CATALOG: Readonly<Record<HarnessRuntime, OarHarnessDescriptor>> =
  Object.freeze({
    claude: Object.freeze({
      id: 'claude',
      label: 'Claude Code',
      cliCommand: 'claude',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_CLAUDE,
      mcpLoadingTier: 'native_always_load',
    }),
    codex: Object.freeze({
      id: 'codex',
      label: 'Codex',
      cliCommand: 'codex',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    antigravity: Object.freeze({
      id: 'antigravity',
      label: 'Antigravity',
      cliCommand: 'antigravity',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_GEMINI_AGENTS,
      mcpLoadingTier: 'native_lazy_list',
    }),
    devin: Object.freeze({
      id: 'devin',
      label: 'Devin',
      cliCommand: 'devin',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS_CLAUDE,
      mcpLoadingTier: 'eager_needs_search',
    }),
    opencode: Object.freeze({
      id: 'opencode',
      label: 'OpenCode',
      cliCommand: 'opencode',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS_CLAUDE,
      mcpLoadingTier: 'eager_needs_search',
    }),
    pi: Object.freeze({
      id: 'pi',
      label: 'Pi',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS_CLAUDE,
      mcpLoadingTier: 'eager_needs_search',
    }),
    cursor: Object.freeze({
      id: 'cursor',
      label: 'Cursor',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'vault_hotswap',
      nativeInstructionFiles: NATIVE_AGENTS_CLAUDE,
      mcpLoadingTier: 'eager_needs_search',
    }),
    kimi: Object.freeze({
      id: 'kimi',
      label: 'Kimi',
      cliCommand: 'kimi',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    grok: Object.freeze({
      id: 'grok',
      label: 'Grok',
      cliCommand: 'grok',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    qwen: Object.freeze({
      id: 'qwen',
      label: 'Qwen',
      cliCommand: 'qwen',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    qoder: Object.freeze({
      id: 'qoder',
      label: 'Qoder',
      cliCommand: 'qodercli',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    codebuddy: Object.freeze({
      id: 'codebuddy',
      label: 'CodeBuddy',
      cliCommand: 'codebuddy',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS_CLAUDE,
      mcpLoadingTier: 'eager_needs_search',
    }),
    factory: Object.freeze({
      id: 'factory',
      label: 'Factory',
      cliCommand: 'droid',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    dsh: Object.freeze({
      id: 'dsh',
      label: 'DSH',
      cliCommand: 'dsh',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    muse: Object.freeze({
      id: 'muse',
      label: 'Muse Code',
      cliCommand: 'muse',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
    }),
    dim: Object.freeze({
      id: 'dim',
      label: 'Dim',
      cliCommand: 'dima',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    bub: Object.freeze({
      id: 'bub',
      label: 'Bub',
      cliCommand: 'bub',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    'minimax-code': Object.freeze({
      id: 'minimax-code',
      label: 'MiniMax Code',
      cliCommand: 'mcode',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    fx: Object.freeze({
      id: 'fx',
      label: 'fx',
      cliCommand: 'fx',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    vibe: Object.freeze({
      id: 'vibe',
      label: 'Mistral Vibe',
      cliCommand: 'vibe-acp',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'directory_isolated',
      nativeInstructionFiles: NATIVE_AGENTS,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    oi: Object.freeze({
      id: 'oi',
      label: 'oi',
      cliCommand: 'oi',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
      community: true,
    }),
    acp: Object.freeze({
      id: 'acp',
      label: 'ACP',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      credentialStorage: 'api_key_pool',
      nativeInstructionFiles: NATIVE_NONE,
      mcpLoadingTier: 'eager_needs_search',
    }),
  });

export function nativeInstructionFilesForHarness(
  runtime: HarnessRuntime,
): readonly RepoInstructionFilename[] {
  return OAR_HARNESS_CATALOG[runtime].nativeInstructionFiles;
}

export const OAR_MANAGED_HARNESSES: readonly OarHarnessDescriptor[] = Object.freeze([
  OAR_HARNESS_CATALOG.claude,
  OAR_HARNESS_CATALOG.codex,
  OAR_HARNESS_CATALOG.antigravity,
  OAR_HARNESS_CATALOG.devin,
  OAR_HARNESS_CATALOG.opencode,
  OAR_HARNESS_CATALOG.pi,
  OAR_HARNESS_CATALOG.cursor,
  OAR_HARNESS_CATALOG.kimi,
  OAR_HARNESS_CATALOG.grok,
  OAR_HARNESS_CATALOG.qwen,
  OAR_HARNESS_CATALOG.qoder,
  OAR_HARNESS_CATALOG.codebuddy,
  OAR_HARNESS_CATALOG.factory,
  OAR_HARNESS_CATALOG.dsh,
  OAR_HARNESS_CATALOG.muse,
  OAR_HARNESS_CATALOG.dim,
  OAR_HARNESS_CATALOG.bub,
  OAR_HARNESS_CATALOG['minimax-code'],
  OAR_HARNESS_CATALOG.fx,
  OAR_HARNESS_CATALOG.vibe,
  OAR_HARNESS_CATALOG.oi,
]);

export const MANAGED_CLI_RUNTIMES = ['doubao'] as const;
export type ManagedCliRuntime = (typeof MANAGED_CLI_RUNTIMES)[number];
export type ManagedInstallRuntime = OarManagedHarnessRuntime | ManagedCliRuntime;

export interface ManagedCliDescriptor {
  readonly id: ManagedCliRuntime;
  readonly label: string;
  readonly cliCommand: string;
}

export const MANAGED_CLI_DESCRIPTORS: readonly ManagedCliDescriptor[] = Object.freeze([
  Object.freeze({ id: 'doubao', label: '豆包', cliCommand: 'doubao' }),
]);

export function isManagedCliRuntime(value: string | null | undefined): value is ManagedCliRuntime {
  return (MANAGED_CLI_RUNTIMES as readonly string[]).includes(value ?? '');
}

export const oarRuntimeInstallStateSchema = z.enum([
  'available',
  'not_found',
  'unsupported',
  'installing',
  'failed',
]);
export type OarRuntimeInstallState = z.infer<typeof oarRuntimeInstallStateSchema>;

export const oarRuntimeAuthStateSchema = z.enum([
  'logged_in',
  'logged_out',
  'unknown',
  'unsupported',
]);
export type OarRuntimeAuthState = z.infer<typeof oarRuntimeAuthStateSchema>;

export const oarRuntimeModelSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  default: z.literal(true).optional(),
  description: z.string().max(512).optional(),
  thinkingLevels: z.array(thinkingLevelSchema).max(12).optional(),
  thinkingDefault: thinkingLevelSchema.optional(),
  thinkingDetails: z.array(modelOptionDetailSchema).max(12).optional(),
  thinkingUnknown: z.literal(true).optional(),
  supportsFastMode: z.literal(true).optional(),
  free: z.boolean().optional(),
  serviceTierDetails: z.array(modelOptionDetailSchema).max(12).optional(),
});
export type OarRuntimeModel = z.infer<typeof oarRuntimeModelSchema>;

export const oarRuntimeInventoryEntrySchema = z.object({
  runtime: z.union([harnessRuntimeSchema, z.enum(MANAGED_CLI_RUNTIMES)]),
  installState: oarRuntimeInstallStateSchema,
  version: z.string().min(1).max(64).optional(),
  verifiedVersion: z.string().min(1).max(64).optional(),
  availableVersion: z.string().min(1).max(64).nullable().optional(),
  binSha256: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional(),
  installable: z.boolean(),
  authState: oarRuntimeAuthStateSchema,
  accountLabel: z.string().min(1).max(200).optional(),
  models: z.array(oarRuntimeModelSchema).max(500).optional(),
  reason: z.string().min(1).max(400).optional(),
  probedAt: z.number().int().nonnegative(),
  progress: oarRuntimeInstallProgressSchema.nullable().optional(),
});
export type OarRuntimeInventoryEntry = z.infer<typeof oarRuntimeInventoryEntrySchema>;

export const acpAgentSpecSchema = z.object({
  id: z.string().min(1).max(100),
  name: z.string().min(1).max(200),
  command: z.string().min(1).max(4096),
  args: z.array(z.string().max(4096)).max(100).optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type AcpAgentSpec = z.infer<typeof acpAgentSpecSchema>;

export const acpRegistryContractStatusSchema = z.enum([
  'works',
  'needs_sign_in',
  'broken',
  'untested',
]);
export type AcpRegistryContractStatus = z.infer<typeof acpRegistryContractStatusSchema>;

export interface AcpRegistryBinaryTarget {
  readonly archive?: string;
  readonly cmd: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface AcpRegistryDistribution {
  readonly npx?: {
    readonly package: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  };
  readonly uvx?: {
    readonly package: string;
    readonly args?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
  };
  readonly binary?: Readonly<Record<string, AcpRegistryBinaryTarget>>;
}

export interface AcpPublicRegistryPreset {
  readonly id: string;
  readonly name: string;
  readonly version?: string;
  readonly description: string;
  readonly repository?: string;
  readonly website?: string;
  readonly icon?: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly distributionKind?: 'binary' | 'npx' | 'uvx' | 'custom';
  readonly distribution?: AcpRegistryDistribution;
  readonly installable?: boolean;
  readonly contractStatus?: AcpRegistryContractStatus;
  readonly contractReason?: string;
  readonly checkedAt?: string;
}

export function acpPlatformKey(
  platform: string = typeof process !== 'undefined' ? process.platform : 'linux',
  arch: string = typeof process !== 'undefined' ? process.arch : '',
): string {
  const osPart = platform === 'darwin' ? 'darwin' : platform === 'win32' ? 'windows' : 'linux';
  const archPart = arch === 'arm64' ? 'aarch64' : 'x86_64';
  return `${osPart}-${archPart}`;
}

export function resolveAcpDistribution(
  distribution: AcpRegistryDistribution | undefined,
  opts?: { readonly platform?: string; readonly arch?: string },
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
  readonly distributionKind: 'binary' | 'npx' | 'uvx';
} | null {
  if (!distribution) return null;
  const key = acpPlatformKey(opts?.platform, opts?.arch);
  const binTarget = distribution.binary?.[key];
  if (binTarget && binTarget.cmd.trim() !== '') {
    return {
      command: binTarget.cmd,
      args: binTarget.args ?? [],
      ...(binTarget.env ? { env: binTarget.env } : {}),
      distributionKind: 'binary',
    };
  }
  if (distribution.npx && distribution.npx.package.trim() !== '') {
    return {
      command: 'npx',
      args: ['-y', distribution.npx.package, ...(distribution.npx.args ?? [])],
      ...(distribution.npx.env ? { env: distribution.npx.env } : {}),
      distributionKind: 'npx',
    };
  }
  if (distribution.uvx && distribution.uvx.package.trim() !== '') {
    return {
      command: 'uvx',
      args: [distribution.uvx.package, ...(distribution.uvx.args ?? [])],
      ...(distribution.uvx.env ? { env: distribution.uvx.env } : {}),
      distributionKind: 'uvx',
    };
  }
  return null;
}

export const DOUBAO_ACP_AGENT_ID = 'doubao';
export const KIRO_ACP_AGENT_ID = 'kiro';
export {
  ACP_PROVIDER_PREFIX,
  acpAgentIdFromProvider,
  acpProviderId,
  formatAcpWireModel,
  isAcpProviderId,
  parseAcpWireModel,
} from '../protocol/acp-wire.js';

const DOUBAO_ACP_PRESET: AcpPublicRegistryPreset = Object.freeze({
  id: DOUBAO_ACP_AGENT_ID,
  name: '豆包 (Doubao)',
  description: 'ByteDance Doubao CLI native ACP server',
  command: 'doubao',
  args: ['acp', 'serve'],
});

const KIRO_ACP_PRESET: AcpPublicRegistryPreset = Object.freeze({
  id: KIRO_ACP_AGENT_ID,
  name: 'Kiro CLI',
  description: 'Amazon Kiro coding agent in native ACP mode',
  repository: 'https://github.com/kirodotdev/Kiro',
  website: 'https://kiro.dev/docs/cli/acp/',
  icon: 'https://cdn.agentclientprotocol.com/registry/v1/latest/kiro.svg',
  command: 'kiro-cli',
  args: ['acp'],
});

export const ACP_AUTO_DETECT_PRESETS: readonly AcpPublicRegistryPreset[] = Object.freeze([
  DOUBAO_ACP_PRESET,
  KIRO_ACP_PRESET,
]);

export const ACP_PUBLIC_REGISTRY_PRESETS: readonly AcpPublicRegistryPreset[] = Object.freeze([
  Object.freeze({
    id: 'claude-agent-acp',
    name: 'Claude Agent (ACP)',
    description: 'Zed ACP adapter for Claude Code',
    command: 'npx',
    args: ['-y', '@zed-industries/claude-agent-acp'],
  }),
  Object.freeze({
    id: 'codex-acp',
    name: 'Codex (ACP)',
    description: 'Zed ACP adapter for OpenAI Codex',
    command: 'npx',
    args: ['-y', '@zed-industries/codex-acp'],
  }),
  Object.freeze({
    id: 'gemini-acp',
    name: 'Gemini CLI (ACP)',
    description: 'Google Gemini CLI in ACP mode',
    command: 'gemini',
    args: ['--experimental-acp'],
  }),
  Object.freeze({
    id: 'opencode-acp',
    name: 'OpenCode (ACP)',
    description: 'OpenCode native ACP server',
    command: 'opencode',
    args: ['acp'],
  }),
  Object.freeze({
    id: 'kimi-acp',
    name: 'Kimi CLI (ACP)',
    description: 'Kimi Code CLI in ACP mode',
    command: 'kimi',
    args: ['acp'],
  }),
  Object.freeze({
    id: 'dim-acp',
    name: 'Dim (ACP)',
    description: 'Dim community agent in ACP mode',
    command: 'dima',
    args: ['acp'],
  }),
  KIRO_ACP_PRESET,
]);

export function isHarnessRuntime(value: string | null | undefined): value is HarnessRuntime {
  return value !== null && value !== undefined && Object.hasOwn(OAR_HARNESS_CATALOG, value);
}

export const OAR_MANAGED_HARNESS_IDS: readonly OarManagedHarnessRuntime[] = Object.freeze(
  OAR_MANAGED_HARNESSES.map((descriptor) => descriptor.id as OarManagedHarnessRuntime),
);

export const MANAGED_INSTALL_RUNTIME_IDS: readonly ManagedInstallRuntime[] = Object.freeze([
  ...OAR_MANAGED_HARNESS_IDS,
  ...MANAGED_CLI_RUNTIMES,
]);

export const OAR_RUNNER_ONLY_ACCOUNT_VENDORS = [
  'doubao',
] as const satisfies readonly AccountVendor[];

export type OarHarnessAccountVendor = Extract<AccountVendor, OarManagedHarnessRuntime>;

export type OarRunnerAccountVendor =
  OarHarnessAccountVendor | (typeof OAR_RUNNER_ONLY_ACCOUNT_VENDORS)[number];

export function isRunnerOnlyAccountVendor(vendor: AccountVendor): boolean {
  return (OAR_RUNNER_ONLY_ACCOUNT_VENDORS as readonly string[]).includes(vendor);
}

export const OAR_RUNNER_ACCOUNT_VENDORS: readonly OarRunnerAccountVendor[] = Object.freeze(
  ACCOUNT_VENDORS.filter(
    (vendor): vendor is OarRunnerAccountVendor =>
      isHarnessRuntime(vendor) || isRunnerOnlyAccountVendor(vendor),
  ),
);

export const OAR_HARNESS_ACCOUNT_VENDORS: readonly OarHarnessAccountVendor[] = Object.freeze(
  ACCOUNT_VENDORS.filter((vendor): vendor is OarHarnessAccountVendor => isHarnessRuntime(vendor)),
);

export const OAR_SERVER_ONLY_ACCOUNT_VENDORS: readonly AccountVendor[] = Object.freeze(
  ACCOUNT_VENDORS.filter(
    (vendor) => !isHarnessRuntime(vendor) && !isRunnerOnlyAccountVendor(vendor),
  ),
);

export function toHarnessRuntime(value: string | null | undefined): HarnessRuntime | null {
  if (value == null) return null;
  const norm = value.trim().toLowerCase();
  if (norm === 'claude-code' || norm === 'claude code') return 'claude';
  if (norm === 'cairn') return 'pi';
  if (norm === 'opencode-go') return 'opencode';
  if (norm === 'kimi-coding') return 'kimi';
  if (
    norm === 'qwen-token-plan' ||
    norm === 'qwen-token-plan-cn' ||
    norm === 'qwen-token-plan-individual'
  ) {
    return 'qwen';
  }
  if (norm === 'mcode') return 'minimax-code';
  if (norm === 'qodercli') return 'qoder';
  if (norm === 'droid') return 'factory';
  if (isAcpProviderId(norm)) return 'acp';
  return isHarnessRuntime(norm) ? norm : null;
}

export function accountVendorOfHarnessRuntime(
  runtime: HarnessRuntime | string | null | undefined,
): AccountVendor | null {
  const normalized = toHarnessRuntime(runtime);
  if (normalized === null) return null;
  return isAccountVendor(normalized) ? normalized : null;
}

export function getOarHarnessDescriptor(runtime: HarnessRuntime): OarHarnessDescriptor {
  return OAR_HARNESS_CATALOG[runtime];
}

export function harnessMcpLoadingTier(runtime: HarnessRuntime | undefined): HarnessMcpLoadingTier {
  if (runtime === undefined) return 'eager_needs_search';
  return OAR_HARNESS_CATALOG[runtime]?.mcpLoadingTier ?? 'eager_needs_search';
}
