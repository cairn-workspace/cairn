import {
  machineAccountLimitResetsSchema,
  type QuotaGroupHold,
  type QuotaGroupHolds,
  quotaGroupHoldsSchema,
} from '../models/account-limit-resets.js';

export * from '../models/account-limit-resets.js';

import { z } from 'zod';
import {
  oarRuntimeInventoryEntrySchema,
  oarRuntimeModelSchema,
} from '../contracts/oar-harnesses.js';
import { storesQuotaHoldsForVendor } from '../models/account-limit-resets.js';
import {
  accountRoutingModeSchema,
  accountWeightSchema,
  recommendedAccountWeightForPlan,
} from '../models/account-weight.js';
import { reportedModelSchema, runtimeUpdateStatusSchema } from '../models/model-source.js';
import { quotaRenewedSinceHold } from '../models/quota-renewal.js';
import {
  ACCOUNT_VENDORS,
  type AccountVendor,
  accountVendorSchema,
} from '../models/runner-accounts.js';
import { THINKING_LEVELS, thinkingLevelSchema } from '../models/thinking-levels.js';
import { httpsUrlSchema } from '../tools/external-url.js';
import { lanDirectAdvertisedSchema } from './computer-screen.js';
import { osDistributionSchema, osVersionSchema, parseReportedOsIdentity } from './machine-os.js';
import { harnessCapabilityMatrixSchema } from './stream.js';

export const machineHardwareSchema = z.object({
  cpuCores: z.number().int().positive(),
  memoryTotalMb: z.number().int().nonnegative().optional(),
  memoryAvailableMb: z.number().int().nonnegative(),
  loadAvg1: z.number().nonnegative(),
  loadAvg5: z.number().nonnegative().optional(),
  cpuUtilization: z.number().min(0).max(1).optional(),
  memoryPressure: z.number().min(0).max(1).optional(),
  diskFreeMb: z.number().int().nonnegative(),
});
export type MachineHardware = z.infer<typeof machineHardwareSchema>;

export const MACHINE_STRAIN_REASONS = ['memory', 'cpu', 'disk'] as const;
export const machineStrainReasonSchema = z.enum(MACHINE_STRAIN_REASONS);
export type MachineStrainReason = z.infer<typeof machineStrainReasonSchema>;

export const STRAIN_MEMORY_AVAILABLE_RATIO = 0.1;
export const STRAIN_MEMORY_PRESSURE = 1 - STRAIN_MEMORY_AVAILABLE_RATIO;
export const STRAIN_CPU_UTILIZATION = 0.9;
export const STRAIN_DISK_FREE_MB = 5 * 1024;

function memoryPressureOf(hardware: MachineHardware): number | null {
  if (hardware.memoryPressure !== undefined) return hardware.memoryPressure;
  const total = hardware.memoryTotalMb;
  if (total === undefined || total <= 0) return null;
  return 1 - hardware.memoryAvailableMb / total;
}

export function machineStrain(hardware: MachineHardware | null | undefined): MachineStrainReason[] {
  if (hardware == null) return [];
  const reasons: MachineStrainReason[] = [];
  const pressure = memoryPressureOf(hardware);
  if (pressure !== null && pressure >= STRAIN_MEMORY_PRESSURE) reasons.push('memory');
  if (hardware.cpuUtilization !== undefined && hardware.cpuUtilization >= STRAIN_CPU_UTILIZATION) {
    reasons.push('cpu');
  }
  if (hardware.diskFreeMb < STRAIN_DISK_FREE_MB) reasons.push('disk');
  return reasons;
}

export const machineExecutorSchema = z.literal('host');
export type MachineExecutor = z.infer<typeof machineExecutorSchema>;

const codexLoginSchema = z.object({
  state: z.enum(['ok', 'expired', 'absent', 'unknown']),
  expiresAt: z.number().int().nonnegative().optional(),
});

const machineOsPlatformSchema = z.enum(['linux', 'darwin', 'windows', 'other']);
export type MachineOsPlatform = z.infer<typeof machineOsPlatformSchema>;

export function osPlatformOf(nodePlatform: string): MachineOsPlatform {
  if (nodePlatform === 'linux' || nodePlatform === 'darwin') return nodePlatform;
  return nodePlatform === 'win32' ? 'windows' : 'other';
}

const machineArchSchema = z.enum(['x64', 'arm64', 'arm', 'ia32', 'other']);
export type MachineArch = z.infer<typeof machineArchSchema>;

export function archOf(nodeArch: string): MachineArch {
  const parsed = machineArchSchema.safeParse(nodeArch);
  return parsed.success ? parsed.data : 'other';
}

export const RUNNER_OS = ['linux', 'macos', 'windows'] as const;
export const runnerOsSchema = z.enum(RUNNER_OS);
export type RunnerOs = z.infer<typeof runnerOsSchema>;
export const RUNNER_OS_LABELS: Record<RunnerOs, string> = {
  linux: 'Linux',
  macos: 'macOS',
  windows: 'Windows',
};

export function runnerOsOf(
  capabilities: { osPlatform?: MachineOsPlatform } | null | undefined,
): RunnerOs | null {
  const platform = capabilities?.osPlatform;
  if (platform === 'darwin') return 'macos';
  return platform === 'linux' || platform === 'windows' ? platform : null;
}

export const devinReportSchema = z
  .object({
    installed: z.boolean(),
    version: z.string().min(1).max(64).optional(),
    models: z.array(reportedModelSchema).optional(),
    update: runtimeUpdateStatusSchema.optional(),
  })
  .strict();
export type DevinReport = z.infer<typeof devinReportSchema>;

export const antigravityModelSchema = z.object({
  id: z.string().min(1).max(256),
  name: z.string().min(1).max(256),
  thinkingLevels: z.array(thinkingLevelSchema).max(THINKING_LEVELS.length).optional(),
  thinkingDefault: thinkingLevelSchema.optional(),
  thinkingUnknown: z.literal(true).optional(),
});

export const antigravityReportSchema = z
  .object({
    installed: z.boolean(),
    version: z.string().min(1).max(64).optional(),
    authenticated: z.boolean().optional(),
    source: z.enum(['local', 'managed']).optional(),
    accountName: z.string().min(1).max(200).nullable().optional(),
    models: z.array(antigravityModelSchema).max(500).optional(),
  })
  .strict();
export type AntigravityReport = z.infer<typeof antigravityReportSchema>;

/** The per-machine ACP catalog: every agent configured in `<cairnHome>/acp.json`, probed. */
export const acpAuthStateSchema = z.enum(['not_logged_in', 'keychain_locked', 'unknown']);
export type AcpAuthState = z.infer<typeof acpAuthStateSchema>;

export const acpAgentSourceSchema = z.enum(['config', 'auto']);
export type AcpAgentSource = z.infer<typeof acpAgentSourceSchema>;

export const acpReportedModelSchema = z
  .object({
    id: z.string().min(1).max(256),
    name: z.string().min(1).max(256),
    free: z.boolean().optional(),
    thinkingLevels: z.array(thinkingLevelSchema).max(THINKING_LEVELS.length).optional(),
    thinkingDefault: thinkingLevelSchema.optional(),
  })
  .strict();

export const acpReportSchema = z
  .object({
    agents: z
      .array(
        z.discriminatedUnion('status', [
          z
            .object({
              id: z.string().min(1).max(100),
              name: z.string().min(1).max(200),
              status: z.literal('available'),
              source: acpAgentSourceSchema.optional(),
              version: z.string().min(1).max(64).optional(),
              models: z.array(acpReportedModelSchema).max(500).optional(),
            })
            .strict(),
          z
            .object({
              id: z.string().min(1).max(100),
              name: z.string().min(1).max(200),
              status: z.literal('unavailable'),
              source: acpAgentSourceSchema.optional(),
              authState: acpAuthStateSchema.optional(),
              version: z.string().min(1).max(64).optional(),
              error: z.string().min(1).max(500),
            })
            .strict(),
        ]),
      )
      .max(100),
  })
  .strict();
export type AcpReport = z.infer<typeof acpReportSchema>;

export const agentReachReportSchema = z.object({
  version: z.string().min(1).max(32),
  channels: z
    .array(z.object({ channel: z.string().min(1).max(32), status: z.string().min(1).max(32) }))
    .max(64),
});
export type AgentReachReport = z.infer<typeof agentReachReportSchema>;

const permissionStateSchema = z.enum(['granted', 'not_required', 'denied', 'unknown']);
export type PermissionState = z.infer<typeof permissionStateSchema>;

export const hostPermissionsSchema = z
  .object({
    accessibility: permissionStateSchema,
    automation: permissionStateSchema,
    screenRecording: permissionStateSchema,
  })
  .strict();
export type HostPermissions = z.infer<typeof hostPermissionsSchema>;

export const legacyConfinementReportSchema = z
  .object({
    state: z.enum(['checking', 'ready', 'not-applicable', 'unavailable']),
    invocation: z.uuid(),
    generation: z.number().int().positive(),
    revision: z.number().int().positive(),
    reason: z.enum(['startup-failed', 'cleanup-failed', 'unsupported-platform']).optional(),
  })
  .strict();

export const GITHUB_PUSH_REPO_STATES = ['write', 'no-write', 'unauthenticated', 'unknown'] as const;
export const githubPushRepoStateSchema = z.enum(GITHUB_PUSH_REPO_STATES);
export type GithubPushRepoState = z.infer<typeof githubPushRepoStateSchema>;

export const GITHUB_PUSH_LOGIN_STATES = ['ok', 'unauthenticated', 'unknown'] as const;
export const githubPushLoginStateSchema = z.enum(GITHUB_PUSH_LOGIN_STATES);
export type GithubPushLoginState = z.infer<typeof githubPushLoginStateSchema>;

export const GITHUB_PUSH_MAX_REPOS = 200;
export const GITHUB_PUSH_REPORT_MAX_AGE_MS = 15 * 60_000;

export const githubPushRepoEntrySchema = z
  .object({
    repo: z
      .string()
      .min(3)
      .max(200)
      .regex(/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/),
    state: githubPushRepoStateSchema,
    checkedAt: z.number().int().nonnegative(),
  })
  .strict();
export type GithubPushRepoEntry = z.infer<typeof githubPushRepoEntrySchema>;

export const githubPushReportSchema = z
  .object({
    login: githubPushLoginStateSchema,
    checkedAt: z.number().int().nonnegative(),
    repos: z.array(githubPushRepoEntrySchema).max(GITHUB_PUSH_MAX_REPOS),
  })
  .strict();
export type GithubPushReport = z.infer<typeof githubPushReportSchema>;

export const RUNNER_AUTO_UPDATE_STATES = [
  'idle',
  'downloading',
  'waiting-idle',
  'swapping',
  'rolled-back',
  'unsupported',
  'failed',
] as const;
export const runnerAutoUpdateStateSchema = z.enum(RUNNER_AUTO_UPDATE_STATES);
export type RunnerAutoUpdateState = z.infer<typeof runnerAutoUpdateStateSchema>;

export const RUNNER_AUTO_UPDATE_REASONS = [
  'desktop-bundled',
  'managed-by-desktop',
  'homebrew',
  'docker',
  'development',
  'read-only',
  'no-asset',
  'offline',
  'checksum-mismatch',
  'smoke-failed',
  'blocked',
  'rollback-failed',
  'failed',
] as const;
export const runnerAutoUpdateReasonSchema = z.enum(RUNNER_AUTO_UPDATE_REASONS);
export type RunnerAutoUpdateReason = z.infer<typeof runnerAutoUpdateReasonSchema>;

export const runnerAutoUpdateReportSchema = z
  .object({
    supported: z.boolean(),
    state: runnerAutoUpdateStateSchema,
    targetVersion: z.string().min(1).max(64).nullable().optional(),
    reason: runnerAutoUpdateReasonSchema.nullable().optional(),
    failedVersion: z.string().min(1).max(64).nullable().optional(),
    restoredVersion: z.string().min(1).max(64).nullable().optional(),
    activeTaskCount: z.number().int().nonnegative().optional(),
    keepTerminals: z.boolean().optional(),
  })
  .strict();
export type RunnerAutoUpdateReport = z.infer<typeof runnerAutoUpdateReportSchema>;

export const machineDiskLocationSchema = z.object({
  volume: z.string().min(1).max(260),
  totalMb: z.number().int().nonnegative(),
  path: z.string().min(1).max(4096),
});
export type MachineDiskLocation = z.infer<typeof machineDiskLocationSchema>;

export const machineWorkspaceDiskSchema = z.object({
  freeMb: z.number().int().nonnegative(),
  floorMb: z.number().int().positive(),
  blocked: z.boolean(),
  reclaimed: z.number().int().nonnegative(),
  reclaimFailures: z.number().int().positive().optional(),
  location: machineDiskLocationSchema.optional(),
});
export type MachineWorkspaceDisk = z.infer<typeof machineWorkspaceDiskSchema>;

export const MACHINE_CLEANUP_GROUP_IDS = ['worktrees', 'caches', 'logs'] as const;
export const machineCleanupGroupIdSchema = z.enum(MACHINE_CLEANUP_GROUP_IDS);
export type MachineCleanupGroupId = z.infer<typeof machineCleanupGroupIdSchema>;

export const machineCleanupGroupSchema = z.strictObject({
  id: machineCleanupGroupIdSchema,
  sizeMb: z.number().int().nonnegative().max(1_000_000_000),
});
export type MachineCleanupGroup = z.infer<typeof machineCleanupGroupSchema>;

export const DESKTOP_UNAVAILABLE_REASONS = [
  'unsupported-platform',
  'no-display',
  'not-installed',
  'installing',
  'install-failed',
  'needs-permission',
  'screen-sharing-off',
] as const;
export const desktopUnavailableReasonSchema = z.preprocess(
  (v) => (v === 'no-vnc-server' ? 'not-installed' : v),
  z.enum(DESKTOP_UNAVAILABLE_REASONS),
);
export type DesktopUnavailableReason = z.infer<typeof desktopUnavailableReasonSchema>;

export const DESKTOP_PERMISSION_STATES = ['granted', 'denied', 'unknown'] as const;
export const desktopPermissionStateSchema = z.preprocess(
  (v) => (v === true ? 'granted' : v === false ? 'denied' : v),
  z.enum(DESKTOP_PERMISSION_STATES),
);
export type DesktopPermissionState = z.infer<typeof desktopPermissionStateSchema>;

export const machineDesktopPermissionsSchema = z.strictObject({
  accessibility: desktopPermissionStateSchema,
  screenRecording: desktopPermissionStateSchema,
});
export type MachineDesktopPermissions = z.infer<typeof machineDesktopPermissionsSchema>;

export const machineDesktopGrantTargetSchema = z.strictObject({
  appName: z.string().min(1),
  bundleId: z.string().min(1),
  path: z.string().min(1),
  version: z.string().min(1).optional(),
});
export type MachineDesktopGrantTarget = z.infer<typeof machineDesktopGrantTargetSchema>;

export const DESKTOP_NEXT_STEPS = [
  'install',
  'upgrade',
  'start-driver',
  'grant-accessibility',
  'grant-screen-recording',
] as const;
export const desktopNextStepSchema = z.enum(DESKTOP_NEXT_STEPS);
export type DesktopNextStep = z.infer<typeof desktopNextStepSchema>;

export const machineDesktopInstallSchema = z.strictObject({
  auto: z.boolean(),
  command: z.string().optional(),
});
export type MachineDesktopInstall = z.infer<typeof machineDesktopInstallSchema>;

/** Whether this runner can serve its own desktop; `reason` says why not when `ready` is false. */
export const machineDesktopSchema = z.strictObject({
  ready: z.boolean(),
  reason: desktopUnavailableReasonSchema.optional(),
  detail: z.string().optional(),
  permissions: machineDesktopPermissionsSchema.optional(),
  grantTarget: machineDesktopGrantTargetSchema.optional(),
  nextStep: desktopNextStepSchema.nullable().optional(),
  install: machineDesktopInstallSchema.optional(),
  lanDirect: lanDirectAdvertisedSchema.optional(),
  screenLocked: z.boolean().optional(),
  loginWindow: z.boolean().optional(),
  autoUnlockConfigured: z.boolean().optional(),
});
export type MachineDesktop = z.infer<typeof machineDesktopSchema>;

export const machineToolNameSchema = z.string().regex(/^[a-z][a-z0-9_]{0,63}$/);
export const machineToolSchema = z.strictObject({
  name: machineToolNameSchema,
  description: z.string().max(2000).optional(),
  inputSchema: z.record(z.string(), z.unknown()),
  ready: z.boolean(),
  unavailableReason: z.string().min(1).max(300).optional(),
});
export type MachineTool = z.infer<typeof machineToolSchema>;

export { ACCOUNT_VENDORS, type AccountVendor, accountVendorSchema };

export const ACCOUNT_STATES = [
  'signed-in',
  'signed-out',
  'expired',
  'limited',
  'suspended',
  'unknown',
] as const;
export type AccountState = (typeof ACCOUNT_STATES)[number];
export const accountStateSchema = z.enum(ACCOUNT_STATES);

export const machineAccountUsageWindowScopeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('account') }),
  z.object({ kind: z.literal('model'), name: z.string().min(1).max(64) }),
  z.object({ kind: z.literal('models'), name: z.string().min(1).max(64) }),
]);
export type MachineAccountUsageWindowScope = z.infer<typeof machineAccountUsageWindowScopeSchema>;

export const machineAccountUsageWindowSchema = z.object({
  name: z.string().min(1).max(64),
  id: z.string().min(1).max(64).optional(),
  durationMs: z.number().int().positive().optional(),
  scope: machineAccountUsageWindowScopeSchema.optional(),
  usedPercent: z.number().min(0).max(100),
  resetsAt: z.string().min(1).max(64).optional(),
});
export type MachineAccountUsageWindow = z.infer<typeof machineAccountUsageWindowSchema>;

export const machineAccountUsageSchema = z.object({
  windows: z.array(machineAccountUsageWindowSchema).max(16),
  updatedAt: z.number().int().nonnegative(),
});
export type MachineAccountUsage = z.infer<typeof machineAccountUsageSchema>;

export const machineAccountQuotaSyncSchema = z.object({
  refreshing: z.boolean(),
  lastAttemptAt: z.number().int().nonnegative().optional(),
  nextRetryAt: z.number().int().nonnegative().optional(),
  lastError: z.enum(['timeout', 'rate_limited', 'unsupported', 'auth', 'failed']).optional(),
  partial: z.boolean().optional(),
});
export type MachineAccountQuotaSync = z.infer<typeof machineAccountQuotaSyncSchema>;

export const QUOTA_GROUPS = ['gemini', '3p'] as const;
export type QuotaGroup = (typeof QUOTA_GROUPS)[number];
export const quotaGroupSchema = z.enum(QUOTA_GROUPS);

export const machineAccountEntrySchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  identity: z.string().min(1).max(200).optional(),
  state: accountStateSchema,
  appealUrl: httpsUrlSchema.optional(),
  hostLogin: z.literal(true).optional(),
  plan: z.string().min(1).max(64).optional(),
  weight: accountWeightSchema.optional(),
  usage: machineAccountUsageSchema.optional(),
  quotaSync: machineAccountQuotaSyncSchema.optional(),
  models: z.array(oarRuntimeModelSchema).max(500).optional(),
  limitResets: machineAccountLimitResetsSchema.optional(),
  paused: z.boolean(),
  limitedUntil: z.number().int().nonnegative().optional(),
  cooldownUntil: z.number().int().nonnegative().optional(),
  heldAt: z.number().int().nonnegative().optional(),
  groupHolds: quotaGroupHoldsSchema.optional(),
});
export type MachineAccountEntry = z.infer<typeof machineAccountEntrySchema>;

export const machineDetectedLoginSchema = z.object({
  identity: z.string().min(1).max(200).optional(),
});
export type MachineDetectedLogin = z.infer<typeof machineDetectedLoginSchema>;

export const machineVendorAccountsSchema = z.object({
  activeAccountId: z.string().min(1).max(64).nullable(),
  accounts: z.array(machineAccountEntrySchema).max(32),
  detected: machineDetectedLoginSchema.optional(),
  canSignIn: z.boolean().optional(),
  routingMode: accountRoutingModeSchema.optional(),
});
export type MachineVendorAccounts = z.infer<typeof machineVendorAccountsSchema>;

const vendorAccountSlots = Object.fromEntries(
  ACCOUNT_VENDORS.map((vendor) => [vendor, machineVendorAccountsSchema.optional()]),
) as { [V in AccountVendor]: z.ZodOptional<typeof machineVendorAccountsSchema> };
export const machineAccountsCapabilitiesSchema = z.object(vendorAccountSlots);
export type MachineAccountsCapabilities = z.infer<typeof machineAccountsCapabilitiesSchema>;

export const ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES = ['ask', 'restart', 'keep'] as const;
export type AccountSwitchRunningSessionsMode =
  (typeof ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES)[number];
export const accountSwitchRunningSessionsSchema = z.enum(ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES);

export const machineSpeechModelSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  label: z.string().min(1).max(64),
  sizeBytes: z.number().int().positive(),
  languages: z.number().int().positive().max(1_000),
  vocabulary: z.boolean(),
  state: z.enum(['absent', 'downloading', 'ready', 'failed']),
  progress: z.number().min(0).max(1).optional(),
});
export type MachineSpeechModel = z.infer<typeof machineSpeechModelSchema>;

export const machineTranscribeCapabilitySchema = z.object({
  supported: z.literal(true),
  engine: z.string().min(1).max(64).optional(),
  model: z.string().min(1).max(128).optional(),
  sampleRate: z.literal(16_000).optional(),
  languages: z.array(z.string().min(1).max(32)).max(16).optional(),
  streaming: z.boolean().optional(),
  available: z.boolean().optional(),
  models: z.array(machineSpeechModelSchema).max(32).optional(),
});
export type MachineTranscribeCapability = z.infer<typeof machineTranscribeCapabilitySchema>;

export const machineTtsModelSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,63}$/),
  label: z.string().min(1).max(64),
  sizeBytes: z.number().int().positive(),
  state: z.enum(['absent', 'downloading', 'ready', 'failed']),
  progress: z.number().min(0).max(1).optional(),
});
export type MachineTtsModel = z.infer<typeof machineTtsModelSchema>;

export const machineTtsCapabilitySchema = z.object({
  supported: z.literal(true),
  available: z.boolean().optional(),
  idleUnloadMs: z.number().int().positive().optional(),
  models: z.array(machineTtsModelSchema).max(32).optional(),
});
export type MachineTtsCapability = z.infer<typeof machineTtsCapabilitySchema>;

export const machineCapabilitiesSchema = z.object({
  osPlatform: machineOsPlatformSchema.optional(),
  osDistribution: osDistributionSchema.optional(),
  osVersion: osVersionSchema.optional(),
  arch: machineArchSchema.optional(),
  computerName: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^\P{C}+$/u)
    .optional(),
  hostname: z.string().min(1).max(253).optional(),
  mcpServers: z.array(z.string()),
  skills: z.array(z.string()),
  hardware: machineHardwareSchema.optional(),
  executor: z.preprocess(
    (value) => (value === 'host' ? 'host' : undefined),
    machineExecutorSchema.optional(),
  ),
  ownBrowser: z.literal(true).optional(),
  computerKind: z.preprocess(
    (value) => (value === 'host' ? 'host' : undefined),
    z.literal('host').optional(),
  ),
  mcpConnectors: z.literal(true).optional(),
  claimGeneration: z.literal(true).optional(),
  coordinatorWorkspace: z.literal(true).optional(),
  machineTools: z.array(machineToolSchema).max(64).optional(),
  desktop: machineDesktopSchema.optional(),
  // The agent-browser sessions open on the runner right now (`agentBrowserSessionName`); a browser idles out after an
  // hour, and its computer shows only while its session is listed here.
  openBrowsers: z
    .array(z.string().regex(/^cairn-[0-9a-f]{10}$/))
    .max(64)
    .optional(),
  runnerProtocolVersion: z.number().int().nonnegative().max(1_000_000).optional(),
  runnerReleaseVersion: z.string().min(1).max(64).optional(),
  runnerAutoUpdate: runnerAutoUpdateReportSchema.optional(),
  codexLogin: codexLoginSchema.optional(),
  devin: devinReportSchema.optional(),
  antigravity: antigravityReportSchema.optional(),
  acp: acpReportSchema.optional(),
  antigravityUsage: z.literal(true).optional(),
  modelTurnProbe: z.literal(true).optional(),
  agentReach: agentReachReportSchema.optional(),
  scrapling: z.object({ version: z.string().min(1).max(32) }).optional(),
  hostPermissions: hostPermissionsSchema.optional(),
  confinement: legacyConfinementReportSchema.optional(),
  githubPush: githubPushReportSchema.optional(),
  workspaceDisk: machineWorkspaceDiskSchema.optional(),
  cleanup: z.array(machineCleanupGroupSchema).max(8).optional(),
  harnesses: z.array(harnessCapabilityMatrixSchema).optional(),
  runtimes: z.array(oarRuntimeInventoryEntrySchema).max(64).optional(),
  accounts: machineAccountsCapabilitiesSchema.optional(),
  probeSpawnsLastHour: z.number().int().nonnegative().max(1_000_000).optional(),
  cachedProjectIds: z.array(z.string().min(1).max(64)).max(256).optional(),
  transcribe: machineTranscribeCapabilitySchema.optional(),
  tts: machineTtsCapabilitySchema.optional(),
});
export type MachineCapabilities = z.infer<typeof machineCapabilitiesSchema>;

export function parseReportedCapabilities(raw: unknown): MachineCapabilities | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const base = z
    .object({
      mcpServers: z.array(z.string()),
      skills: z.array(z.string()),
    })
    .safeParse({ mcpServers: rec.mcpServers, skills: rec.skills });
  if (!base.success) return undefined;
  const osPlatform = machineOsPlatformSchema.safeParse(rec.osPlatform);
  const arch = machineArchSchema.safeParse(rec.arch);
  const hardware = machineHardwareSchema.safeParse(rec.hardware);
  const executor = machineExecutorSchema.safeParse(rec.executor);
  const codexLogin = codexLoginSchema.safeParse(rec.codexLogin);
  const devin = devinReportSchema.safeParse(rec.devin);
  const antigravity = antigravityReportSchema.safeParse(rec.antigravity);
  const acp = acpReportSchema.safeParse(rec.acp);
  const agentReach = agentReachReportSchema.safeParse(rec.agentReach);
  const scrapling = machineCapabilitiesSchema.shape.scrapling.safeParse(rec.scrapling);
  const hostPermissions = hostPermissionsSchema.safeParse(rec.hostPermissions);
  const computerName = machineCapabilitiesSchema.shape.computerName.safeParse(rec.computerName);
  const reportedHostname = machineCapabilitiesSchema.shape.hostname.safeParse(rec.hostname);
  const runnerProtocolVersion = machineCapabilitiesSchema.shape.runnerProtocolVersion.safeParse(
    rec.runnerProtocolVersion,
  );
  const runnerReleaseVersion = machineCapabilitiesSchema.shape.runnerReleaseVersion.safeParse(
    rec.runnerReleaseVersion,
  );
  const runnerAutoUpdate = runnerAutoUpdateReportSchema.safeParse(rec.runnerAutoUpdate);
  const confinement = legacyConfinementReportSchema.safeParse(rec.confinement);
  const githubPush = githubPushReportSchema.safeParse(rec.githubPush);
  const workspaceDisk = machineWorkspaceDiskSchema.safeParse(rec.workspaceDisk);
  const cleanup = machineCapabilitiesSchema.shape.cleanup.safeParse(rec.cleanup);
  const machineTools = machineCapabilitiesSchema.shape.machineTools.safeParse(rec.machineTools);
  const desktop = machineDesktopSchema.safeParse(rec.desktop);
  const openBrowsers = machineCapabilitiesSchema.shape.openBrowsers.safeParse(rec.openBrowsers);
  const harnesses = Array.isArray(rec.harnesses)
    ? {
        success: true as const,
        data: rec.harnesses.flatMap((item) => {
          const parsed = harnessCapabilityMatrixSchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        }),
      }
    : machineCapabilitiesSchema.shape.harnesses.safeParse(rec.harnesses);
  const runtimes = Array.isArray(rec.runtimes)
    ? {
        success: true as const,
        data: rec.runtimes.flatMap((item) => {
          const parsed = oarRuntimeInventoryEntrySchema.safeParse(item);
          return parsed.success ? [parsed.data] : [];
        }),
      }
    : machineCapabilitiesSchema.shape.runtimes.safeParse(rec.runtimes);
  const accounts = machineAccountsCapabilitiesSchema.safeParse(
    normalizeLegacyAccountsPayload(rec.accounts),
  );
  const probeSpawnsLastHour = machineCapabilitiesSchema.shape.probeSpawnsLastHour.safeParse(
    rec.probeSpawnsLastHour,
  );
  const cachedProjectIds = machineCapabilitiesSchema.shape.cachedProjectIds.safeParse(
    rec.cachedProjectIds,
  );
  const transcribe = machineTranscribeCapabilitySchema.safeParse(rec.transcribe);
  const tts = machineTtsCapabilitySchema.safeParse(rec.tts);
  return {
    ...base.data,
    ...(osPlatform.success ? { osPlatform: osPlatform.data } : {}),
    ...parseReportedOsIdentity(rec),
    ...(arch.success ? { arch: arch.data } : {}),
    ...(computerName.success && computerName.data !== undefined
      ? { computerName: computerName.data }
      : {}),
    ...(reportedHostname.success && reportedHostname.data !== undefined
      ? { hostname: reportedHostname.data }
      : {}),
    ...(codexLogin.success ? { codexLogin: codexLogin.data } : {}),
    ...(devin.success ? { devin: devin.data } : {}),
    ...(antigravity.success ? { antigravity: antigravity.data } : {}),
    ...(acp.success ? { acp: acp.data } : {}),
    ...(rec.antigravityUsage === true ? { antigravityUsage: true } : {}),
    ...(rec.modelTurnProbe === true ? { modelTurnProbe: true } : {}),
    ...(agentReach.success ? { agentReach: agentReach.data } : {}),
    ...(scrapling.success && scrapling.data !== undefined ? { scrapling: scrapling.data } : {}),
    ...(hostPermissions.success ? { hostPermissions: hostPermissions.data } : {}),
    ...(hardware.success ? { hardware: hardware.data } : {}),
    ...(executor.success ? { executor: executor.data } : {}),
    ...(rec.ownBrowser === true ? { ownBrowser: true as const } : {}),
    ...(rec.computerKind === 'host' ? { computerKind: 'host' as const } : {}),
    ...(rec.mcpConnectors === true ? { mcpConnectors: true as const } : {}),
    ...(rec.claimGeneration === true ? { claimGeneration: true as const } : {}),
    ...(rec.coordinatorWorkspace === true ? { coordinatorWorkspace: true as const } : {}),
    ...(machineTools.success && machineTools.data !== undefined
      ? { machineTools: machineTools.data }
      : {}),
    ...(desktop.success ? { desktop: desktop.data } : {}),
    ...(openBrowsers.success && openBrowsers.data !== undefined
      ? { openBrowsers: openBrowsers.data }
      : {}),
    ...(harnesses.success && harnesses.data !== undefined ? { harnesses: harnesses.data } : {}),
    ...(runtimes.success && runtimes.data !== undefined ? { runtimes: runtimes.data } : {}),
    ...(runnerProtocolVersion.success && runnerProtocolVersion.data !== undefined
      ? { runnerProtocolVersion: runnerProtocolVersion.data }
      : {}),
    ...(runnerReleaseVersion.success && runnerReleaseVersion.data !== undefined
      ? { runnerReleaseVersion: runnerReleaseVersion.data }
      : {}),
    ...(runnerAutoUpdate.success ? { runnerAutoUpdate: runnerAutoUpdate.data } : {}),
    ...(confinement.success ? { confinement: confinement.data } : {}),
    ...(githubPush.success ? { githubPush: githubPush.data } : {}),
    ...(workspaceDisk.success ? { workspaceDisk: workspaceDisk.data } : {}),
    ...(cleanup.success && cleanup.data !== undefined ? { cleanup: cleanup.data } : {}),
    ...(accounts.success && accounts.data !== undefined ? { accounts: accounts.data } : {}),
    ...(probeSpawnsLastHour.success && probeSpawnsLastHour.data !== undefined
      ? { probeSpawnsLastHour: probeSpawnsLastHour.data }
      : {}),
    ...(cachedProjectIds.success && cachedProjectIds.data !== undefined
      ? { cachedProjectIds: cachedProjectIds.data }
      : {}),
    ...(transcribe.success ? { transcribe: transcribe.data } : {}),
    ...(tts.success ? { tts: tts.data } : {}),
  };
}

export * from './runner-protocol.js';
export * from './runner-version.js';

export function runsLegacyMacSandbox(
  capabilities: Pick<MachineCapabilities, 'osPlatform' | 'confinement'> | null | undefined,
): boolean {
  const state = capabilities?.confinement?.state;
  return capabilities?.osPlatform === 'darwin' && state !== undefined && state !== 'not-applicable';
}

export function parseStoredCapabilities(raw: unknown): MachineCapabilities | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  return parseReportedCapabilities(raw) ?? null;
}

function maxFutureHold(
  previous: number | undefined,
  reported: number | undefined,
  now: number,
): number | undefined {
  const prevFuture = typeof previous === 'number' && previous > now ? previous : undefined;
  const repFuture = typeof reported === 'number' && reported > now ? reported : undefined;
  if (prevFuture !== undefined && repFuture !== undefined) return Math.max(prevFuture, repFuture);
  return prevFuture ?? repFuture;
}

function mergeHold(
  previous: QuotaGroupHold | undefined,
  reported: QuotaGroupHold | undefined,
  usage: MachineAccountUsage | undefined,
  group: QuotaGroup | null,
  now: number,
): QuotaGroupHold {
  const limitedUntil = maxFutureHold(previous?.limitedUntil, reported?.limitedUntil, now);
  const cooldownUntil = maxFutureHold(previous?.cooldownUntil, reported?.cooldownUntil, now);
  if (limitedUntil === undefined && cooldownUntil === undefined) return {};
  const heldAt = Math.max(previous?.heldAt ?? 0, reported?.heldAt ?? 0);
  const hold: QuotaGroupHold = {
    ...(limitedUntil !== undefined ? { limitedUntil } : {}),
    ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    ...(heldAt > 0 ? { heldAt } : {}),
  };
  return quotaRenewedSinceHold(hold, usage, group, now) ? {} : hold;
}

function mergeGroupHolds(
  previous: QuotaGroupHolds | undefined,
  reported: QuotaGroupHolds | undefined,
  usage: MachineAccountUsage | undefined,
  now: number,
): QuotaGroupHolds | undefined {
  const next: QuotaGroupHolds = {};
  for (const group of QUOTA_GROUPS) {
    const hold = mergeHold(previous?.[group], reported?.[group], usage, group, now);
    if (Object.keys(hold).length > 0) next[group] = hold;
  }
  return Object.keys(next).length > 0 ? next : undefined;
}

function everyModelFamilyQuotaGroupHeld(
  entry: Pick<MachineAccountEntry, 'limitedUntil' | 'groupHolds'>,
  now: number,
): boolean {
  if (typeof entry.limitedUntil === 'number' && entry.limitedUntil > now) return true;
  return (
    (entry.groupHolds?.gemini?.limitedUntil ?? 0) > now &&
    (entry.groupHolds?.['3p']?.limitedUntil ?? 0) > now
  );
}

function normalizeLegacyAccountsPayload(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return raw;
  const out: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
  for (const [vendor, slot] of Object.entries(out)) {
    if (typeof slot !== 'object' || slot === null || Array.isArray(slot)) continue;
    const rec = slot as Record<string, unknown>;
    let nextSlot: Record<string, unknown> = rec;
    if (rec.routingMode === 'order') {
      nextSlot = { ...nextSlot, routingMode: 'balanced' };
    }
    const vendorParsed = accountVendorSchema.safeParse(vendor);
    if (
      vendorParsed.success &&
      !storesQuotaHoldsForVendor(vendorParsed.data) &&
      Array.isArray(rec.accounts)
    ) {
      nextSlot = {
        ...nextSlot,
        accounts: rec.accounts.map((item) => {
          if (typeof item !== 'object' || item === null || Array.isArray(item)) return item;
          const {
            limitedUntil: _l,
            cooldownUntil: _c,
            heldAt: _h,
            groupHolds: _g,
            ...rest
          } = item as Record<string, unknown>;
          return rest.state === 'limited' ? { ...rest, state: 'signed-in' } : rest;
        }),
      };
    }
    out[vendor] = nextSlot;
  }
  return out;
}

function stripUnstoredAccountHolds(entry: MachineAccountEntry): MachineAccountEntry {
  const { limitedUntil: _l, cooldownUntil: _c, heldAt: _h, groupHolds: _g, ...rest } = entry;
  return rest.state === 'limited' ? { ...rest, state: 'signed-in' } : rest;
}

function seedInitialAccountWeight(reported: MachineAccountEntry): MachineAccountEntry {
  if (reported.weight !== undefined) return reported;
  return { ...reported, weight: recommendedAccountWeightForPlan(reported.plan) };
}

function mergeReportedAccountEntry(
  previous: MachineAccountEntry | undefined,
  reported: MachineAccountEntry,
  now: number,
  vendor?: AccountVendor,
): MachineAccountEntry {
  const keepHolds = vendor === undefined || storesQuotaHoldsForVendor(vendor);
  const normalizedReported = keepHolds ? reported : stripUnstoredAccountHolds(reported);
  if (previous === undefined) return seedInitialAccountWeight(normalizedReported);
  const preservedWeight = normalizedReported.weight ?? previous.weight;
  if (normalizedReported.state === 'signed-out' || normalizedReported.state === 'expired') {
    return preservedWeight !== undefined
      ? { ...normalizedReported, weight: preservedWeight }
      : normalizedReported;
  }
  const prevIdentity = previous.identity?.trim().toLowerCase() ?? '';
  const repIdentity = normalizedReported.identity?.trim().toLowerCase() ?? '';
  if (prevIdentity !== '' && repIdentity !== '' && prevIdentity !== repIdentity) {
    return seedInitialAccountWeight(normalizedReported);
  }
  const hold = keepHolds
    ? mergeHold(previous, normalizedReported, normalizedReported.usage, null, now)
    : {};
  const groupHolds = keepHolds
    ? mergeGroupHolds(
        previous.groupHolds,
        normalizedReported.groupHolds,
        normalizedReported.usage,
        now,
      )
    : undefined;
  const {
    limitedUntil: _prevLimited,
    cooldownUntil: _prevCooldown,
    heldAt: _prevHeldAt,
    groupHolds: _prevGroups,
    ...base
  } = normalizedReported;
  const merged: MachineAccountEntry = {
    ...base,
    ...(preservedWeight !== undefined ? { weight: preservedWeight } : {}),
    ...hold,
    ...(groupHolds !== undefined ? { groupHolds } : {}),
    ...(base.usage === undefined && previous.usage !== undefined && base.state !== 'suspended'
      ? { usage: previous.usage }
      : {}),
    ...(base.models === undefined && previous.models !== undefined && base.state !== 'suspended'
      ? { models: previous.models }
      : {}),
  };
  if (keepHolds && merged.state === 'signed-in' && everyModelFamilyQuotaGroupHeld(merged, now)) {
    return { ...merged, state: 'limited' };
  }
  return merged;
}

function mergeReportedAccounts(
  previous: MachineAccountsCapabilities | undefined,
  reported: MachineAccountsCapabilities | undefined,
  now: number,
): MachineAccountsCapabilities | undefined {
  if (reported === undefined) return undefined;
  const next: MachineAccountsCapabilities = { ...(previous ?? {}), ...reported };
  for (const vendor of ACCOUNT_VENDORS) {
    const repSlot = reported[vendor];
    if (repSlot === undefined) continue;
    const prevSlot = previous?.[vendor];
    const prevById = new Map((prevSlot?.accounts ?? []).map((entry) => [entry.id, entry]));
    const routingMode = repSlot.routingMode ?? prevSlot?.routingMode;
    next[vendor] = {
      ...repSlot,
      ...(routingMode !== undefined ? { routingMode } : {}),
      accounts: repSlot.accounts.map((entry) =>
        mergeReportedAccountEntry(prevById.get(entry.id), entry, now, vendor),
      ),
    };
  }
  return next;
}

export function mergeReportedCapabilities(
  previous: MachineCapabilities | null | undefined,
  reported: MachineCapabilities,
  now: number = Date.now(),
): MachineCapabilities {
  let next = reported;
  if (next.osPlatform === undefined && previous?.osPlatform !== undefined) {
    next = { ...next, osPlatform: previous.osPlatform };
  }
  if (next.osDistribution === undefined && previous?.osDistribution !== undefined) {
    next = { ...next, osDistribution: previous.osDistribution };
  }
  if (next.osVersion === undefined && previous?.osVersion !== undefined) {
    next = { ...next, osVersion: previous.osVersion };
  }
  if (next.hardware === undefined && previous?.hardware !== undefined) {
    next = { ...next, hardware: previous.hardware };
  }
  if (next.antigravity === undefined && previous?.antigravity !== undefined) {
    next = { ...next, antigravity: previous.antigravity };
  }
  if (next.codexLogin === undefined && previous?.codexLogin !== undefined) {
    next = { ...next, codexLogin: previous.codexLogin };
  }
  if (next.devin === undefined && previous?.devin !== undefined) {
    next = { ...next, devin: previous.devin };
  }
  if (next.acp === undefined && previous?.acp !== undefined) {
    next = { ...next, acp: previous.acp };
  }
  if (
    (next.runtimes === undefined || next.runtimes.length === 0) &&
    previous?.runtimes !== undefined &&
    previous.runtimes.length > 0
  ) {
    next = { ...next, runtimes: previous.runtimes };
  }
  if (next.accounts === undefined && previous?.accounts !== undefined) {
    next = { ...next, accounts: previous.accounts };
  } else {
    const mergedAccounts = mergeReportedAccounts(previous?.accounts, next.accounts, now);
    if (mergedAccounts !== undefined) {
      next = { ...next, accounts: mergedAccounts };
    }
  }
  return next;
}

export const requiredCapabilitiesSchema = z.object({
  mcpServers: z.array(z.string()).optional(),
  models: z.array(z.string()).optional(),
  os: runnerOsSchema.optional(),
});
export type RequiredCapabilities = z.infer<typeof requiredCapabilitiesSchema>;

export function capabilityMissingLabels(missing: {
  mcpServers?: string[];
  models?: string[];
  os?: RunnerOs;
}): string[] {
  return [
    ...(missing.os !== undefined ? [RUNNER_OS_LABELS[missing.os]] : []),
    ...(missing.mcpServers ?? []).map((slug) => `MCP server "${slug}"`),
    ...(missing.models ?? []).map((id) => `model "${id}"`),
  ];
}

export const stepQueueBlockedSchema = z.object({
  kind: z.enum([
    'machine-offline',
    'machine-retired',
    'runner-outdated',
    'capability-missing',
    'runtime-disabled',
    'model-unavailable',
    'local-path',
    'claude-rate-limited',
    'claude-logged-out',
    'devin-subscription',
    'antigravity-subscription',
    'account-switched',
    'coordinator-provider-missing',
    'coordinator-provider-no-key',
    'no-computer',
    'blocked-by',
    'github-push-missing',
    'server-updating',
  ]),
  missing: z.array(z.string()),
  deadEnd: z.array(z.string()).optional(),
  platform: runnerOsSchema.optional(),
});
export type StepQueueBlocked = z.infer<typeof stepQueueBlockedSchema>;
