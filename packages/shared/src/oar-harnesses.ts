import { z } from 'zod';
import { type HarnessRuntime, harnessRuntimeSchema } from './records/stream.js';
import { thinkingLevelSchema } from './thinking-levels.js';

export type OarManagedHarnessRuntime = Exclude<HarnessRuntime, 'acp'>;

export interface OarHarnessDescriptor {
  readonly id: HarnessRuntime;
  readonly label: string;
  readonly cliCommand: string | null;
  readonly executionEnvironment: 'host-local';
  readonly isolatesConfigDir: false;
  readonly supportsModelSelection: boolean;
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
    }),
    codex: Object.freeze({
      id: 'codex',
      label: 'Codex',
      cliCommand: 'codex',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    antigravity: Object.freeze({
      id: 'antigravity',
      label: 'Antigravity',
      cliCommand: 'antigravity',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    devin: Object.freeze({
      id: 'devin',
      label: 'Devin',
      cliCommand: 'devin',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    opencode: Object.freeze({
      id: 'opencode',
      label: 'OpenCode',
      cliCommand: 'opencode',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    pi: Object.freeze({
      id: 'pi',
      label: 'Pi',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    cursor: Object.freeze({
      id: 'cursor',
      label: 'Cursor',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    kimi: Object.freeze({
      id: 'kimi',
      label: 'Kimi',
      cliCommand: 'kimi',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    grok: Object.freeze({
      id: 'grok',
      label: 'Grok',
      cliCommand: 'grok',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    qwen: Object.freeze({
      id: 'qwen',
      label: 'Qwen',
      cliCommand: 'qwen',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    qoder: Object.freeze({
      id: 'qoder',
      label: 'Qoder',
      cliCommand: 'qodercli',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    codebuddy: Object.freeze({
      id: 'codebuddy',
      label: 'CodeBuddy',
      cliCommand: 'codebuddy',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    factory: Object.freeze({
      id: 'factory',
      label: 'Factory',
      cliCommand: 'droid',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    bottega: Object.freeze({
      id: 'bottega',
      label: 'Bottega',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    dsh: Object.freeze({
      id: 'dsh',
      label: 'DSH',
      cliCommand: 'dsh',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
    }),
    morph: Object.freeze({
      id: 'morph',
      label: 'Morph',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      community: true,
    }),
    cybion: Object.freeze({
      id: 'cybion',
      label: 'Cybion',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      community: true,
    }),
    dim: Object.freeze({
      id: 'dim',
      label: 'Dim',
      cliCommand: 'dima',
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: true,
      community: true,
    }),
    acp: Object.freeze({
      id: 'acp',
      label: 'ACP',
      cliCommand: null,
      executionEnvironment: 'host-local',
      isolatesConfigDir: false,
      supportsModelSelection: false,
    }),
  });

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
  OAR_HARNESS_CATALOG.bottega,
  OAR_HARNESS_CATALOG.dsh,
  OAR_HARNESS_CATALOG.morph,
  OAR_HARNESS_CATALOG.cybion,
  OAR_HARNESS_CATALOG.dim,
]);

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
  thinkingLevels: z.array(thinkingLevelSchema).max(12).optional(),
});
export type OarRuntimeModel = z.infer<typeof oarRuntimeModelSchema>;

export const oarRuntimeInventoryEntrySchema = z.object({
  runtime: harnessRuntimeSchema,
  installState: oarRuntimeInstallStateSchema,
  version: z.string().min(1).max(64).optional(),
  installable: z.boolean(),
  authState: oarRuntimeAuthStateSchema,
  accountLabel: z.string().min(1).max(200).optional(),
  models: z.array(oarRuntimeModelSchema).max(500).optional(),
  reason: z.string().min(1).max(400).optional(),
  probedAt: z.number().int().nonnegative(),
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

export interface AcpPublicRegistryPreset {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly command: string;
  readonly args: readonly string[];
}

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
]);

export function isHarnessRuntime(value: string | null | undefined): value is HarnessRuntime {
  return value !== null && value !== undefined && Object.hasOwn(OAR_HARNESS_CATALOG, value);
}

export function getOarHarnessDescriptor(runtime: HarnessRuntime): OarHarnessDescriptor {
  return OAR_HARNESS_CATALOG[runtime];
}
