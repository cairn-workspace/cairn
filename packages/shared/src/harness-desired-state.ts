import { z } from 'zod';
import { type HarnessRuntime, harnessRuntimeSchema } from './records/stream.js';

export const HARNESS_AUTO_UPDATE_DISABLE_ENV: Readonly<Record<string, string>> = Object.freeze({
  AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
  OPENCODE_DISABLE_AUTOUPDATE: '1',
  DISABLE_AUTOUPDATER: '1',
  PI_SKIP_VERSION_CHECK: '1',
});

export const SHA256_HEX_PATTERN = /^[a-fA-F0-9]{64}$/;

export const desiredHarnessPinSchema = z.object({
  version: z.string().trim().min(1).max(64),
  checksum: z.string().trim().regex(SHA256_HEX_PATTERN).optional(),
  updatedAt: z.number().int().nonnegative().optional(),
});
export type DesiredHarnessPin = z.infer<typeof desiredHarnessPinSchema>;

export const desiredHarnessVersionsSchema = z.partialRecord(
  harnessRuntimeSchema,
  desiredHarnessPinSchema,
);
export type DesiredHarnessVersions = z.infer<typeof desiredHarnessVersionsSchema>;

export const harnessDriftStatusSchema = z.enum([
  'matched',
  'version_mismatch',
  'checksum_mismatch',
  'missing',
]);
export type HarnessDriftStatus = z.infer<typeof harnessDriftStatusSchema>;

export const harnessDriftEntrySchema = z.object({
  runtime: harnessRuntimeSchema,
  desiredVersion: z.string().min(1).max(64),
  desiredChecksum: z.string().regex(SHA256_HEX_PATTERN).optional(),
  desiredUpdatedAt: z.number().int().nonnegative().optional(),
  reportedVersion: z.string().min(1).max(64).optional(),
  reportedChecksum: z.string().regex(SHA256_HEX_PATTERN).optional(),
  status: harnessDriftStatusSchema,
});
export type HarnessDriftEntry = z.infer<typeof harnessDriftEntrySchema>;

export function normalizeHarnessVersion(version: string): string {
  return version.trim().replace(/^v(?=\d)/i, '');
}

export interface MachineHarnessFacts {
  readonly capabilities?: {
    readonly runtimes?: ReadonlyArray<{
      readonly runtime: HarnessRuntime;
      readonly installState: string;
      readonly version?: string | undefined;
      readonly verifiedVersion?: string | undefined;
      readonly binSha256?: string | undefined;
    }>;
    readonly antigravity?: { readonly installed: boolean; readonly version?: string | undefined };
    readonly devin?: { readonly installed: boolean; readonly version?: string | undefined };
  } | null;
  readonly claudeCodeReport?: {
    readonly installed: boolean;
    readonly version?: string | null | undefined;
  } | null;
}

function reportedForRuntime(
  facts: MachineHarnessFacts,
  runtime: HarnessRuntime,
): { installed: boolean; version?: string; checksum?: string } {
  const entry = facts.capabilities?.runtimes?.find((item) => item.runtime === runtime);
  if (entry !== undefined) {
    const version = entry.verifiedVersion ?? entry.version;
    return {
      installed: entry.installState === 'available',
      ...(version !== undefined ? { version } : {}),
      ...(entry.binSha256 !== undefined ? { checksum: entry.binSha256 } : {}),
    };
  }
  if (runtime === 'antigravity' && facts.capabilities?.antigravity !== undefined) {
    return {
      installed: facts.capabilities.antigravity.installed,
      ...(facts.capabilities.antigravity.version !== undefined
        ? { version: facts.capabilities.antigravity.version }
        : {}),
    };
  }
  if (runtime === 'devin' && facts.capabilities?.devin !== undefined) {
    return {
      installed: facts.capabilities.devin.installed,
      ...(facts.capabilities.devin.version !== undefined
        ? { version: facts.capabilities.devin.version }
        : {}),
    };
  }
  if (runtime === 'claude' && facts.claudeCodeReport != null) {
    return {
      installed: facts.claudeCodeReport.installed,
      ...(facts.claudeCodeReport.version ? { version: facts.claudeCodeReport.version } : {}),
    };
  }
  return { installed: false };
}

export function computeMachineHarnessDrift(
  facts: MachineHarnessFacts,
  desired: DesiredHarnessVersions | null | undefined,
): HarnessDriftEntry[] {
  if (desired == null) return [];
  const entries: HarnessDriftEntry[] = [];
  for (const [rawRuntime, pin] of Object.entries(desired)) {
    if (pin === undefined) continue;
    const parsedRuntime = harnessRuntimeSchema.safeParse(rawRuntime);
    if (!parsedRuntime.success) continue;
    const runtime = parsedRuntime.data;
    const reported = reportedForRuntime(facts, runtime);
    let status: HarnessDriftStatus = 'matched';
    if (!reported.installed) {
      status = 'missing';
    } else if (
      reported.version === undefined ||
      normalizeHarnessVersion(reported.version) !== normalizeHarnessVersion(pin.version)
    ) {
      status = 'version_mismatch';
    } else if (
      pin.checksum !== undefined &&
      (reported.checksum === undefined ||
        reported.checksum.toLowerCase() !== pin.checksum.toLowerCase())
    ) {
      status = 'checksum_mismatch';
    }
    entries.push({
      runtime,
      desiredVersion: pin.version,
      ...(pin.checksum !== undefined ? { desiredChecksum: pin.checksum.toLowerCase() } : {}),
      ...(pin.updatedAt !== undefined ? { desiredUpdatedAt: pin.updatedAt } : {}),
      ...(reported.version !== undefined ? { reportedVersion: reported.version } : {}),
      ...(reported.checksum !== undefined
        ? { reportedChecksum: reported.checksum.toLowerCase() }
        : {}),
      status,
    });
  }
  return entries;
}

export function driftedHarnesses(
  entries: readonly HarnessDriftEntry[] | null | undefined,
): HarnessDriftEntry[] {
  if (entries == null) return [];
  return entries.filter((entry) => entry.status !== 'matched');
}

export function harnessDriftForRuntime(
  entries: readonly HarnessDriftEntry[] | null | undefined,
  runtime: HarnessRuntime,
): HarnessDriftEntry | null {
  if (entries == null) return null;
  const found = entries.find((entry) => entry.runtime === runtime && entry.status !== 'matched');
  return found ?? null;
}
