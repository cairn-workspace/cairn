import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { cpus, hostname, loadavg, release, totalmem } from 'node:os';
import {
  archOf,
  type MachineCapabilities,
  type MachineWorkspaceDisk,
  machineCapabilitiesSchema,
  osPlatformOf,
  parseWindowsMajorVersion,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { probeAvailableMemoryMb } from '../../inventory/memory-probe.js';
import { parseOsRelease } from '../../machine/desktop/linux-desktop-install.js';
import {
  type OarPresenceCapabilities,
  withOarPresenceProbeGrace,
} from '../oar/presence-capabilities.js';
import type { RunnerAccountVendor } from '../oar/runner-accounts.js';
import type { AccountProbeDirtyOptions, CachedAccountProber, OarRunnerRelease } from './types.js';

const ACCOUNT_REFRESH_MS = 5 * 60_000;
const ACCOUNT_RESET_SETTLE_MS = 30_000;
const OS_DISTRIBUTION_PATTERN = /^[a-z0-9._-]+$/;

export function nextAccountRefreshAt(
  accounts: MachineCapabilities['accounts'] | undefined,
  now: number,
  refreshMs: number = ACCOUNT_REFRESH_MS,
): number {
  let next = now + refreshMs;
  const consider = (at: number | undefined): void => {
    if (typeof at === 'number' && at > now) next = Math.min(next, at + ACCOUNT_RESET_SETTLE_MS);
  };
  for (const vendor of Object.values(accounts ?? {})) {
    for (const entry of vendor?.accounts ?? []) {
      consider(entry.limitedUntil);
      consider(entry.cooldownUntil);
      for (const hold of Object.values(entry.groupHolds ?? {})) {
        consider(hold?.limitedUntil);
        consider(hold?.cooldownUntil);
      }
      for (const window of entry.usage?.windows ?? []) {
        if (window.usedPercent >= 100 && window.resetsAt !== undefined) {
          consider(Date.parse(window.resetsAt));
        }
      }
    }
  }
  return next;
}

export function createCachedAccountProber(options: {
  readonly snapshot: (opts?: {
    readonly forceRefresh?: boolean;
    readonly vendors?: readonly RunnerAccountVendor[];
  }) => Promise<MachineCapabilities['accounts']>;
  readonly cachedSnapshot?: () => MachineCapabilities['accounts'];
  readonly onError?: (error: unknown) => void;
  readonly withGrace?: <T>(promise: Promise<T>) => Promise<T | undefined>;
  readonly now?: () => number;
  readonly refreshMs?: number;
}): CachedAccountProber {
  const withGrace = options.withGrace ?? withOarPresenceProbeGrace;
  const now = options.now ?? Date.now;
  let cachedAccounts: MachineCapabilities['accounts'] | undefined;
  let accountsProbeInFlight: Promise<MachineCapabilities['accounts']> | undefined;
  let accountsSnapshotCompleted = false;
  let dirtyAll = true;
  const dirtyVendors = new Set<RunnerAccountVendor>();
  let forceNextProbe = true;
  let refreshDueAt = Number.POSITIVE_INFINITY;
  let changes = 0;
  let cachedAtChange = -1;
  const hasDirtyWork = (): boolean => dirtyAll || dirtyVendors.size > 0;
  const unchangedSinceCached = (): MachineCapabilities['accounts'] | undefined => {
    if (cachedAtChange === changes) return cachedAccounts;
    const partial = options.cachedSnapshot?.();
    return partial !== undefined && Object.keys(partial).length > 0 ? partial : undefined;
  };

  return {
    markDirty(dirtyOpts?: AccountProbeDirtyOptions) {
      const force = dirtyOpts?.force ?? true;
      const vendors = dirtyOpts?.vendors;
      if (vendors !== undefined && vendors.length > 0) {
        if (!dirtyAll) {
          for (const vendor of vendors) dirtyVendors.add(vendor);
        }
      } else {
        dirtyAll = true;
        dirtyVendors.clear();
      }
      if (force) forceNextProbe = true;
      changes += 1;
    },
    syncObserved() {
      const partial = options.cachedSnapshot?.();
      if (partial === undefined || Object.keys(partial).length === 0) return;
      cachedAccounts = partial;
      cachedAtChange = changes;
      refreshDueAt = nextAccountRefreshAt(partial, now(), options.refreshMs);
    },
    async probe(onLateResolve?: () => void): Promise<MachineCapabilities['accounts']> {
      const dueByTimer = now() >= refreshDueAt;
      if (dueByTimer && !hasDirtyWork()) {
        dirtyAll = true;
        dirtyVendors.clear();
        forceNextProbe = false;
      }
      if (accountsSnapshotCompleted && !hasDirtyWork() && accountsProbeInFlight === undefined) {
        return unchangedSinceCached();
      }
      if (accountsProbeInFlight === undefined) {
        const vendors =
          !dirtyAll && dirtyVendors.size > 0 && accountsSnapshotCompleted
            ? [...dirtyVendors]
            : undefined;
        const forceRefresh = forceNextProbe;
        dirtyAll = false;
        dirtyVendors.clear();
        forceNextProbe = false;
        const changeAtStart = changes;
        let timedOut = false;
        const snapshotOpts = vendors !== undefined ? { forceRefresh, vendors } : { forceRefresh };
        const started = options.snapshot(snapshotOpts).then(
          (snap) => {
            accountsProbeInFlight = undefined;
            cachedAccounts =
              vendors !== undefined && cachedAccounts !== undefined
                ? { ...cachedAccounts, ...snap }
                : snap;
            cachedAtChange = changeAtStart;
            accountsSnapshotCompleted = true;
            refreshDueAt = nextAccountRefreshAt(cachedAccounts, now(), options.refreshMs);
            if (timedOut || changeAtStart !== changes) onLateResolve?.();
            return unchangedSinceCached();
          },
          (error: unknown) => {
            accountsProbeInFlight = undefined;
            options.onError?.(error);
            accountsSnapshotCompleted = true;
            refreshDueAt = now() + (options.refreshMs ?? ACCOUNT_REFRESH_MS);
            return unchangedSinceCached();
          },
        );
        accountsProbeInFlight = started;
        const withinGrace = await withGrace(started);
        if (withinGrace !== undefined) return withinGrace;
        timedOut = true;
        return unchangedSinceCached();
      }
      return (await withGrace(accountsProbeInFlight)) ?? unchangedSinceCached();
    },
  };
}

export function probeComputerName(
  platform: string = process.platform,
  readComputerName: () => string = () =>
    execFileSync('scutil', ['--get', 'ComputerName'], { encoding: 'utf8', timeout: 2_000 }),
): string | undefined {
  if (platform !== 'darwin') return undefined;
  try {
    return machineCapabilitiesSchema.shape.computerName.safeParse(readComputerName()).data;
  } catch {
    return undefined;
  }
}

export function probeOsDistribution(
  platform: string = process.platform,
  readRelease: () => string = () => readFileSync('/etc/os-release', 'utf8'),
): string | undefined {
  if (platform !== 'linux') return undefined;
  try {
    const id = parseOsRelease(readRelease()).id.trim().toLowerCase();
    return id.length >= 1 && id.length <= 64 && OS_DISTRIBUTION_PATTERN.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

const ROLLING_RELEASE_DISTRIBUTIONS: ReadonlySet<string> = new Set([
  'arch',
  'archlinux',
  'manjaro',
  'gentoo',
  'opensuse-tumbleweed',
]);
const OS_VERSION_ID_PATTERN = /^VERSION_ID=["']?([A-Za-z0-9._-]+)["']?\s*$/m;

export function probeOsVersion(
  platform: string = process.platform,
  readRelease: () => string = () => readFileSync('/etc/os-release', 'utf8'),
  readKernelRelease: () => string = release,
): string | undefined {
  try {
    if (platform === 'win32') {
      return parseWindowsMajorVersion(readKernelRelease());
    }
    if (platform !== 'linux') return undefined;
    const text = readRelease();
    if (ROLLING_RELEASE_DISTRIBUTIONS.has(parseOsRelease(text).id)) return undefined;
    const raw = OS_VERSION_ID_PATTERN.exec(text)?.[1];
    if (raw === undefined) return undefined;
    return raw.split('.').slice(0, 2).join('.');
  } catch {
    return undefined;
  }
}

export function buildOarRunnerPresenceCapabilities(
  input: {
    readonly computerName?: string | undefined;
    readonly osDistribution?: string | undefined;
    readonly osVersion?: string | undefined;
    readonly disk: MachineWorkspaceDisk;
    readonly cleanup?: MachineCapabilities['cleanup'];
    readonly runtimes: OarPresenceCapabilities;
    readonly release: OarRunnerRelease;
    readonly machineTools: MachineCapabilities['machineTools'];
    readonly desktop: MachineCapabilities['desktop'];
    readonly ownBrowser?: true | undefined;
    readonly ownBrowserStatus?: MachineCapabilities['ownBrowserStatus'];
    readonly openBrowsers?: MachineCapabilities['openBrowsers'];
    readonly accounts?: MachineCapabilities['accounts'];
    readonly cachedProjectIds?: MachineCapabilities['cachedProjectIds'];
    readonly transcribe?: MachineCapabilities['transcribe'];
  },
  env: {
    readonly platform?: string;
    readonly arch?: string;
    readonly host?: string;
    readonly cpuCores?: number;
    readonly memoryTotalMb?: number;
    readonly memoryAvailableMb?: number;
    readonly loadAvg1?: number;
  } = {},
): MachineCapabilities {
  const osPlatform = osPlatformOf(env.platform ?? process.platform);
  return {
    mcpServers: [],
    osPlatform,
    ...(input.osDistribution !== undefined ? { osDistribution: input.osDistribution } : {}),
    ...(input.osVersion !== undefined ? { osVersion: input.osVersion } : {}),
    arch: archOf(env.arch ?? process.arch),
    hostname: env.host ?? hostname(),
    ...(input.computerName !== undefined ? { computerName: input.computerName } : {}),
    hardware: {
      cpuCores: Math.max(1, env.cpuCores ?? cpus().length),
      memoryTotalMb: Math.max(0, env.memoryTotalMb ?? Math.round(totalmem() / (1024 * 1024))),
      memoryAvailableMb: Math.max(0, env.memoryAvailableMb ?? probeAvailableMemoryMb()),
      loadAvg1: Math.max(0, env.loadAvg1 ?? loadavg()[0] ?? 0),
      diskFreeMb: input.disk.freeMb,
    },
    ...input.runtimes,
    skills: input.runtimes.skills ?? [],
    runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
    ...(input.release.version !== null ? { runnerReleaseVersion: input.release.version } : {}),
    runnerAutoUpdate: input.release.autoUpdate(),
    workspaceDisk: input.disk,
    ...(input.cleanup !== undefined ? { cleanup: input.cleanup } : {}),
    ...(input.machineTools !== undefined ? { machineTools: input.machineTools } : {}),
    ...(input.desktop !== undefined ? { desktop: input.desktop } : {}),
    ...(input.ownBrowser === true ? { ownBrowser: true as const } : {}),
    ...(input.ownBrowserStatus !== undefined ? { ownBrowserStatus: input.ownBrowserStatus } : {}),
    ...(input.openBrowsers !== undefined ? { openBrowsers: input.openBrowsers } : {}),
    ...(input.accounts !== undefined ? { accounts: input.accounts } : {}),
    ...(input.cachedProjectIds !== undefined ? { cachedProjectIds: input.cachedProjectIds } : {}),
    ...(input.transcribe !== undefined ? { transcribe: input.transcribe } : {}),
  };
}

export function createAccountProber(
  accounts: {
    snapshot: (opts?: {
      readonly forceRefresh?: boolean;
      readonly vendors?: readonly RunnerAccountVendor[];
    }) => Promise<MachineCapabilities['accounts']>;
    cachedSnapshot: () => MachineCapabilities['accounts'];
  },
  onError: (error: unknown) => void,
) {
  return createCachedAccountProber({
    snapshot: (opts) => accounts.snapshot(opts),
    cachedSnapshot: () => accounts.cachedSnapshot(),
    onError,
  });
}
