import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { stripMacOsQuarantine } from '@cairn/oar-runtime';
import {
  type DesiredHarnessPin,
  type DesiredHarnessVersions,
  HARNESS_AUTO_UPDATE_DISABLE_ENV,
  type HarnessRuntime,
  harnessRuntimeSchema,
  normalizeHarnessVersion,
  type OarManagedHarnessRuntime,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { sha256File } from '@cairn/shared/managed-bin';
import { childEnv } from '../child-env.js';

const execFileAsync = promisify(execFile);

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
  await stripMacOsQuarantine([binPath]);
  let verifiedVersion: string | undefined;
  try {
    const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
      env: harnessLaunchEnv(opts.env),
      timeout: opts.timeoutMs ?? 10_000,
      maxBuffer: 1024 * 1024,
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
    const meta = verified[entry.runtime];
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
