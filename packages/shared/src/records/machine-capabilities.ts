import semver from 'semver';
import { z } from 'zod';
import { isHotStampRunnerVersion } from '../desktop-shell.js';
import { oarRuntimeInventoryEntrySchema } from '../oar-harnesses.js';
import { lanDirectAdvertisedSchema } from '../protocol/computer-screen.js';
import { THINKING_LEVELS, thinkingLevelSchema } from '../thinking-levels.js';
import { reportedModelSchema, runtimeUpdateStatusSchema } from './model-source.js';
import {
  ACCOUNT_VENDORS,
  type AccountVendor,
  accountVendorSchema,
  accountVendorScopeSchema,
} from './runner-accounts.js';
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
              models: z
                .array(
                  z
                    .object({ id: z.string().min(1).max(256), name: z.string().min(1).max(256) })
                    .strict(),
                )
                .max(500)
                .optional(),
            })
            .strict(),
          z
            .object({
              id: z.string().min(1).max(100),
              name: z.string().min(1).max(200),
              status: z.literal('unavailable'),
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
  })
  .strict();
export type RunnerAutoUpdateReport = z.infer<typeof runnerAutoUpdateReportSchema>;

export const machineWorkspaceDiskSchema = z.object({
  freeMb: z.number().int().nonnegative(),
  floorMb: z.number().int().positive(),
  blocked: z.boolean(),
  reclaimed: z.number().int().nonnegative(),
});
export type MachineWorkspaceDisk = z.infer<typeof machineWorkspaceDiskSchema>;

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

export const ACCOUNT_STATES = ['signed-in', 'signed-out', 'expired', 'limited', 'unknown'] as const;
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

export const machineAccountEntrySchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(120),
  identity: z.string().min(1).max(200).optional(),
  state: accountStateSchema,
  plan: z.string().min(1).max(64).optional(),
  usage: machineAccountUsageSchema.optional(),
  paused: z.boolean(),
  limitedUntil: z.number().int().nonnegative().optional(),
  cooldownUntil: z.number().int().nonnegative().optional(),
});
export type MachineAccountEntry = z.infer<typeof machineAccountEntrySchema>;

export const machineVendorAccountsSchema = z.object({
  activeAccountId: z.string().min(1).max(64).nullable(),
  accounts: z.array(machineAccountEntrySchema).max(32),
  scope: accountVendorScopeSchema.optional(),
});
export type MachineVendorAccounts = z.infer<typeof machineVendorAccountsSchema>;

export const machineAccountsCapabilitiesSchema = z.object({
  claude: machineVendorAccountsSchema.optional(),
  codex: machineVendorAccountsSchema.optional(),
  devin: machineVendorAccountsSchema.optional(),
  opencode: machineVendorAccountsSchema.optional(),
  antigravity: machineVendorAccountsSchema.optional(),
  codebuddy: machineVendorAccountsSchema.optional(),
  xai: machineVendorAccountsSchema.optional(),
  copilot: machineVendorAccountsSchema.optional(),
});
export type MachineAccountsCapabilities = z.infer<typeof machineAccountsCapabilitiesSchema>;

export const ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES = ['ask', 'restart', 'keep'] as const;
export type AccountSwitchRunningSessionsMode =
  (typeof ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES)[number];
export const accountSwitchRunningSessionsSchema = z.enum(ACCOUNT_SWITCH_RUNNING_SESSIONS_MODES);

export const machineCapabilitiesSchema = z.object({
  osPlatform: machineOsPlatformSchema.optional(),
  osDistribution: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9._-]+$/)
    .optional(),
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
  harnesses: z.array(harnessCapabilityMatrixSchema).optional(),
  runtimes: z.array(oarRuntimeInventoryEntrySchema).max(64).optional(),
  accounts: machineAccountsCapabilitiesSchema.optional(),
  probeSpawnsLastHour: z.number().int().nonnegative().max(1_000_000).optional(),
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
  const osDistribution = machineCapabilitiesSchema.shape.osDistribution.safeParse(
    rec.osDistribution,
  );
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
  const machineTools = machineCapabilitiesSchema.shape.machineTools.safeParse(rec.machineTools);
  const desktop = machineDesktopSchema.safeParse(rec.desktop);
  const openBrowsers = machineCapabilitiesSchema.shape.openBrowsers.safeParse(rec.openBrowsers);
  const harnesses = machineCapabilitiesSchema.shape.harnesses.safeParse(rec.harnesses);
  const runtimes = machineCapabilitiesSchema.shape.runtimes.safeParse(rec.runtimes);
  const accounts = machineAccountsCapabilitiesSchema.safeParse(rec.accounts);
  const probeSpawnsLastHour = machineCapabilitiesSchema.shape.probeSpawnsLastHour.safeParse(
    rec.probeSpawnsLastHour,
  );
  return {
    ...base.data,
    ...(osPlatform.success ? { osPlatform: osPlatform.data } : {}),
    ...(osDistribution.success && osDistribution.data !== undefined
      ? { osDistribution: osDistribution.data }
      : {}),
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
    ...(accounts.success && accounts.data !== undefined ? { accounts: accounts.data } : {}),
    ...(probeSpawnsLastHour.success && probeSpawnsLastHour.data !== undefined
      ? { probeSpawnsLastHour: probeSpawnsLastHour.data }
      : {}),
  };
}

/**
 * Bump both together whenever the machine wire changes: the server then refuses new work
 * for older runners instead of letting them drop frames they do not understand.
 */
export const RUNNER_PROTOCOL_VERSION = 6;
/**
 * Protocol 5 runners follow the server-owned run epoch and send `runEpoch` and `requestId` on
 * every session report; a protocol 4 runner bumps epochs itself and omits both, so the server
 * would reject its reports. The floor is 5: such a runner is told to update instead of taking
 * work it cannot finish.
 */
export const MIN_SUPPORTED_RUNNER_PROTOCOL = 5;
/** `reason` of the 409 the server returns when dispatch targets a runner below the window. */
export const RUNNER_OUT_OF_WINDOW = 'runner_out_of_window';

export function runnerProtocolOf(
  capabilities: Pick<MachineCapabilities, 'runnerProtocolVersion'> | null | undefined,
): number {
  return capabilities?.runnerProtocolVersion ?? 0;
}

export function runnerOutOfWindow(
  capabilities: MachineCapabilities | null | undefined,
  floor: number,
): boolean {
  return runnerProtocolOf(capabilities) < floor;
}

export function runnerNeedsUpdate(capabilities: MachineCapabilities | null | undefined): boolean {
  return capabilities != null && runnerProtocolOf(capabilities) < RUNNER_PROTOCOL_VERSION;
}

export function runnerNeedsVersionUpdate(
  capabilities:
    | Pick<
        MachineCapabilities,
        'runnerProtocolVersion' | 'runnerReleaseVersion' | 'runnerAutoUpdate'
      >
    | null
    | undefined,
  targetVersion: string | null | undefined,
): boolean {
  if (capabilities == null) return false;
  if (runnerProtocolOf(capabilities) < RUNNER_PROTOCOL_VERSION) return true;
  if (targetVersion == null) return false;
  const parsedTarget = semver.valid(targetVersion);
  if (parsedTarget === null || parsedTarget === '0.0.0') return false;
  const current = capabilities.runnerReleaseVersion;
  if (current === undefined) {
    return (
      capabilities.runnerAutoUpdate?.supported === true &&
      capabilities.runnerAutoUpdate.state !== 'unsupported'
    );
  }
  const parsedCurrent = semver.valid(current);
  if (parsedCurrent === null || parsedCurrent === '0.0.0') {
    return (
      capabilities.runnerAutoUpdate?.supported === true &&
      capabilities.runnerAutoUpdate.state !== 'unsupported'
    );
  }
  if (isHotStampRunnerVersion(parsedCurrent) && !isHotStampRunnerVersion(parsedTarget)) {
    return true;
  }
  return semver.lt(parsedCurrent, parsedTarget);
}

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

export function mergeReportedCapabilities(
  previous: MachineCapabilities | null | undefined,
  reported: MachineCapabilities,
): MachineCapabilities {
  let next = reported;
  if (next.osPlatform === undefined && previous?.osPlatform !== undefined) {
    next = { ...next, osPlatform: previous.osPlatform };
  }
  if (next.hardware === undefined && previous?.hardware !== undefined) {
    next = { ...next, hardware: previous.hardware };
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
