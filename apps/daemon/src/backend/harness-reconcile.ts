import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, join, win32 } from 'node:path';
import { promisify } from 'node:util';
import { defaultRuntimeProbeTimeoutMs, stripMacOsQuarantine } from '@cairn/oar-runtime';
import {
  type DesiredHarnessPin,
  type DesiredHarnessVersions,
  HARNESS_AUTO_UPDATE_DISABLE_ENV,
  type HarnessRuntime,
  harnessRuntimeSchema,
  isHarnessRuntime,
  normalizeHarnessVersion,
  OAR_HARNESS_CATALOG,
  type OarManagedHarnessRuntime,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { sha256File } from '@cairn/shared/managed-bin';
import { readEnvValue } from '@cairn/shared/shell-env';
import { childEnv } from '../machine/child-env.js';

const execFileAsync = promisify(execFile);

export function resolveManagedHarnessBinaryPath(
  home: string,
  runtime: HarnessRuntime,
  opts?: {
    readonly platform?: NodeJS.Platform;
    readonly exists?: (path: string) => boolean;
    readonly env?: NodeJS.ProcessEnv;
  },
): string | null {
  const cli = OAR_HARNESS_CATALOG[runtime]?.cliCommand;
  if (!cli) return null;
  const platform = opts?.platform ?? process.platform;
  const pathExists = opts?.exists ?? existsSync;
  const pathJoin = platform === 'win32' ? win32.join : join;
  const pathSep = platform === 'win32' ? ';' : ':';
  const rawPath = readEnvValue(opts?.env ?? process.env, 'PATH', platform) ?? '';
  const pathDirs = rawPath
    .split(pathSep)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const searchDirs = new Set<string>([
    pathJoin(home, 'runtimes', runtime, 'current', 'bin'),
    ...pathDirs,
    ...(platform === 'win32'
      ? []
      : [join(dirname(home), '.local', 'bin'), '/usr/local/bin', '/opt/homebrew/bin']),
  ]);
  const candidates = platform === 'win32' ? [`${cli}.exe`, `${cli}.cmd`, `${cli}.bat`, cli] : [cli];
  for (const dir of searchDirs) {
    for (const name of candidates) {
      const fullPath = pathJoin(dir, name);
      if (pathExists(fullPath)) return fullPath;
    }
  }
  return null;
}

function escapeWinCmdArg(value: string): string {
  return value.replace(/[()[\]%!^"`<>&|;, *?]/g, '^$&');
}

function buildVersionProbeCommand(
  binPath: string,
  platform: NodeJS.Platform,
  launchEnv: Readonly<Record<string, string>>,
): {
  readonly file: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments: boolean;
} {
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(binPath)) {
    return {
      file: readEnvValue(launchEnv, 'ComSpec', 'win32') || 'cmd.exe',
      args: ['/d', '/s', '/c', `"${escapeWinCmdArg(binPath)}" --version`],
      windowsVerbatimArguments: true,
    };
  }
  return {
    file: binPath,
    args: ['--version'],
    windowsVerbatimArguments: false,
  };
}

export const RUNNER_AUTO_UPDATE_DISABLE_ENV: Readonly<Record<string, string>> = Object.freeze({
  ...HARNESS_AUTO_UPDATE_DISABLE_ENV,
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  DISABLE_AUTOUPDATER: '1',
  PI_SKIP_VERSION_CHECK: '1',
});

export function harnessLaunchEnv(
  extra: NodeJS.ProcessEnv = {},
  parent: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  return childEnv({ ...RUNNER_AUTO_UPDATE_DISABLE_ENV, ...extra }, parent);
}

const SEMVER_IN_OUTPUT = /\b(?:v)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)\b/;

export function parseVersionOutput(output: string): string | null {
  const match = SEMVER_IN_OUTPUT.exec(output);
  return match?.[1] ?? null;
}

export interface VerifyHarnessBinaryOptions {
  readonly expectedVersion?: string;
  readonly expectedChecksum?: string;
  readonly timeoutMs?: number;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly execProbe?: (
    file: string,
    args: readonly string[],
    options: {
      readonly env: Record<string, string>;
      readonly timeout: number;
      readonly maxBuffer: number;
      readonly windowsHide?: boolean;
      readonly windowsVerbatimArguments?: boolean;
    },
  ) => Promise<{ readonly stdout: string; readonly stderr: string }>;
}

export interface HarnessBinaryVerification {
  readonly ok: boolean;
  readonly binPath: string;
  readonly binSha256?: string;
  readonly verifiedVersion?: string;
  readonly mismatchReason?: string;
}

export async function verifyHarnessBinary(
  binPath: string,
  opts: VerifyHarnessBinaryOptions = {},
): Promise<HarnessBinaryVerification> {
  if (!existsSync(binPath)) {
    return { ok: false, binPath, mismatchReason: 'binary_missing' };
  }
  let binSha256: string;
  try {
    binSha256 = sha256File(binPath).toLowerCase();
  } catch (err) {
    return {
      ok: false,
      binPath,
      mismatchReason: `checksum_read_failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (
    opts.expectedChecksum !== undefined &&
    binSha256 !== opts.expectedChecksum.trim().toLowerCase()
  ) {
    return {
      ok: false,
      binPath,
      binSha256,
      mismatchReason: `checksum_mismatch: expected ${opts.expectedChecksum.toLowerCase()}, got ${binSha256}`,
    };
  }
  const platform = opts.platform ?? process.platform;
  await stripMacOsQuarantine([binPath], { platform });
  let verifiedVersion: string | undefined;
  try {
    const launchEnv = harnessLaunchEnv(opts.env);
    const cmd = buildVersionProbeCommand(binPath, platform, launchEnv);
    const runProbe =
      opts.execProbe ?? ((file, args, options) => execFileAsync(file, [...args], options));
    const { stdout, stderr } = await runProbe(cmd.file, cmd.args, {
      env: launchEnv,
      timeout: opts.timeoutMs ?? defaultRuntimeProbeTimeoutMs(platform),
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      ...(cmd.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
    const parsed = parseVersionOutput(`${stdout}\n${stderr}`);
    if (parsed !== null) verifiedVersion = parsed;
  } catch (err) {
    return {
      ok: false,
      binPath,
      binSha256,
      mismatchReason: `version_probe_failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (verifiedVersion === undefined) {
    return {
      ok: false,
      binPath,
      binSha256,
      mismatchReason: 'version_unparseable',
    };
  }
  if (
    opts.expectedVersion !== undefined &&
    normalizeHarnessVersion(verifiedVersion) !== normalizeHarnessVersion(opts.expectedVersion)
  ) {
    return {
      ok: false,
      binPath,
      binSha256,
      verifiedVersion,
      mismatchReason: `version_mismatch: expected ${opts.expectedVersion}, got ${verifiedVersion}`,
    };
  }
  return {
    ok: true,
    binPath,
    binSha256,
    verifiedVersion,
  };
}

export interface ReconcileDesiredHarnessesDeps {
  readonly resolveBinaryPath: (runtime: OarManagedHarnessRuntime) => string | null;
  readonly verifyBinary?: typeof verifyHarnessBinary;
  readonly installRuntime: (
    runtime: OarManagedHarnessRuntime,
    pin: DesiredHarnessPin,
  ) => Promise<{ ok: boolean; error?: string }>;
  readonly log?: (message: string) => void;
}

export interface VerifiedHarnessRecord {
  readonly version?: string;
  readonly binSha256?: string;
}

export interface ReconcileDesiredHarnessesResult {
  readonly matched: HarnessRuntime[];
  readonly repaired: HarnessRuntime[];
  readonly failed: Array<{ readonly runtime: HarnessRuntime; readonly reason: string }>;
  readonly verified: Partial<Record<HarnessRuntime, VerifiedHarnessRecord>>;
}

export async function reconcileDesiredHarnesses(
  desired: DesiredHarnessVersions,
  deps: ReconcileDesiredHarnessesDeps,
): Promise<ReconcileDesiredHarnessesResult> {
  const verify = deps.verifyBinary ?? verifyHarnessBinary;
  const matched: HarnessRuntime[] = [];
  const repaired: HarnessRuntime[] = [];
  const failed: Array<{ readonly runtime: HarnessRuntime; readonly reason: string }> = [];
  const verified: Partial<Record<HarnessRuntime, VerifiedHarnessRecord>> = {};

  for (const [rawRuntime, pin] of Object.entries(desired)) {
    if (pin === undefined) continue;
    const parsed = harnessRuntimeSchema.safeParse(rawRuntime);
    if (!parsed.success || parsed.data === 'acp') continue;
    const runtime = parsed.data as OarManagedHarnessRuntime;

    const currentBin = deps.resolveBinaryPath(runtime);
    if (currentBin !== null) {
      const check = await verify(currentBin, {
        expectedVersion: pin.version,
        ...(pin.checksum !== undefined ? { expectedChecksum: pin.checksum } : {}),
      });
      if (check.ok) {
        matched.push(runtime);
        verified[runtime] = {
          ...(check.verifiedVersion !== undefined ? { version: check.verifiedVersion } : {}),
          ...(check.binSha256 !== undefined ? { binSha256: check.binSha256 } : {}),
        };
        continue;
      }
      deps.log?.(
        `harness ${runtime} drift detected (${check.mismatchReason ?? 'mismatch'}); repairing to ${pin.version}`,
      );
    } else {
      deps.log?.(`harness ${runtime} missing; installing pinned ${pin.version}`);
    }

    const installed = await deps.installRuntime(runtime, pin);
    if (!installed.ok) {
      failed.push({ runtime, reason: installed.error ?? 'install_failed' });
      continue;
    }

    const repairedBin = deps.resolveBinaryPath(runtime);
    if (repairedBin === null) {
      failed.push({ runtime, reason: 'binary_missing_after_install' });
      continue;
    }

    const postCheck = await verify(repairedBin, {
      expectedVersion: pin.version,
      ...(pin.checksum !== undefined ? { expectedChecksum: pin.checksum } : {}),
    });
    verified[runtime] = {
      ...(postCheck.verifiedVersion !== undefined ? { version: postCheck.verifiedVersion } : {}),
      ...(postCheck.binSha256 !== undefined ? { binSha256: postCheck.binSha256 } : {}),
    };
    if (postCheck.ok) {
      repaired.push(runtime);
    } else {
      failed.push({ runtime, reason: postCheck.mismatchReason ?? 'post_install_verify_failed' });
    }
  }

  return { matched, repaired, failed, verified };
}

export function applyVerifiedHarnessMetadata(
  entries: readonly OarRuntimeInventoryEntry[] | undefined,
  verified: Readonly<Partial<Record<HarnessRuntime, VerifiedHarnessRecord>>>,
): OarRuntimeInventoryEntry[] | undefined {
  if (entries === undefined) return undefined;
  if (Object.keys(verified).length === 0) return [...entries];
  return entries.map((entry) => {
    const meta = isHarnessRuntime(entry.runtime) ? verified[entry.runtime] : undefined;
    if (meta === undefined) return entry;
    return {
      ...entry,
      ...(meta.version !== undefined
        ? { version: meta.version, verifiedVersion: meta.version }
        : {}),
      ...(meta.binSha256 !== undefined ? { binSha256: meta.binSha256 } : {}),
    };
  });
}

const DEFAULT_MATCHED_RECONCILE_INTERVAL_MS = 30 * 60 * 1000;
const DEFAULT_FAILED_RECONCILE_BASE_MS = 5 * 60 * 1000;
const DEFAULT_FAILED_RECONCILE_MAX_MS = 30 * 60 * 1000;

export function fingerprintDesiredHarnesses(desired: DesiredHarnessVersions): string {
  return Object.entries(desired)
    .filter((entry): entry is [string, DesiredHarnessPin] => entry[1] !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([runtime, pin]) => `${runtime}=${pin.version}@${pin.checksum ?? ''}`)
    .join(';');
}

export class HarnessReconcileTracker {
  private lastKey: string | null = null;
  private lastCompletedAt: number | null = null;
  private lastHadFailures = false;
  private consecutiveFailures = 0;
  private readonly matchedIntervalMs: number;
  private readonly failedBaseMs: number;
  private readonly failedMaxMs: number;

  constructor(opts?: {
    readonly matchedIntervalMs?: number;
    readonly failedBaseMs?: number;
    readonly failedMaxMs?: number;
  }) {
    this.matchedIntervalMs = opts?.matchedIntervalMs ?? DEFAULT_MATCHED_RECONCILE_INTERVAL_MS;
    this.failedBaseMs = opts?.failedBaseMs ?? DEFAULT_FAILED_RECONCILE_BASE_MS;
    this.failedMaxMs = opts?.failedMaxMs ?? DEFAULT_FAILED_RECONCILE_MAX_MS;
  }

  shouldRun(
    desired: DesiredHarnessVersions,
    opts?: { readonly force?: boolean; readonly now?: number },
  ): boolean {
    if (opts?.force === true) return true;
    const key = fingerprintDesiredHarnesses(desired);
    if (key.length === 0) return false;
    if (this.lastKey !== key || this.lastCompletedAt === null) return true;
    const now = opts?.now ?? Date.now();
    const elapsed = Math.max(0, now - this.lastCompletedAt);
    if (!this.lastHadFailures) return elapsed >= this.matchedIntervalMs;
    const backoffMs = Math.min(
      this.failedMaxMs,
      this.failedBaseMs * 2 ** Math.max(0, this.consecutiveFailures - 1),
    );
    return elapsed >= backoffMs;
  }

  recordResult(desired: DesiredHarnessVersions, hadFailures: boolean, now = Date.now()): void {
    const key = fingerprintDesiredHarnesses(desired);
    if (this.lastKey !== key) {
      this.lastKey = key;
      this.consecutiveFailures = 0;
    }
    this.lastCompletedAt = now;
    this.lastHadFailures = hadFailures;
    this.consecutiveFailures = hadFailures ? this.consecutiveFailures + 1 : 0;
  }
}
