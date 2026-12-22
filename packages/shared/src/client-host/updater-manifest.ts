import semver from 'semver';
import { z } from 'zod';

export const NSH_UPDATER_CHANNELS = ['stable', 'beta', 'canary', 'preview'] as const;
export const nshUpdaterChannelSchema = z.enum(NSH_UPDATER_CHANNELS);
export type NshUpdaterChannel = z.infer<typeof nshUpdaterChannelSchema>;

export const NSH_UPDATER_PLATFORMS = [
  'darwin-arm64',
  'darwin-x64',
  'linux-x64',
  'linux-arm64',
  'win32-x64',
  'win32-arm64',
] as const;
export const nshUpdaterPlatformSchema = z.enum(NSH_UPDATER_PLATFORMS);
export type NshUpdaterPlatform = z.infer<typeof nshUpdaterPlatformSchema>;

export const DEFAULT_NSH_FEED_BASE_URL =
  'https://github.com/cairn-workspace/cairn/releases/download';

export const nshCodesignMetadataSchema = z.strictObject({
  mode: z.literal('ad-hoc-only'),
  notarized: z.literal(false),
  requiresDeveloperId: z.literal(false),
});
export type NshCodesignMetadata = z.infer<typeof nshCodesignMetadataSchema>;

export const DEFAULT_NSH_CODESIGN_METADATA: NshCodesignMetadata = {
  mode: 'ad-hoc-only',
  notarized: false,
  requiresDeveloperId: false,
};

export const nshSignatureSchema = z.strictObject({
  algorithm: z.enum(['ed25519', 'minisign']),
  keyId: z.string().min(1).max(128),
  value: z.string().min(16),
});
export type NshSignature = z.infer<typeof nshSignatureSchema>;

export const nshSha256Schema = z
  .string()
  .regex(/^[a-f0-9]{64}$/i, 'invalid sha256 hex digest')
  .transform((value) => value.toLowerCase());

export const nshSemverSchema = z
  .string()
  .refine((value) => semver.valid(value) === value, 'invalid semver version');

export const nshTrialRollbackPolicySchema = z.strictObject({
  enabled: z.boolean(),
  healthCheckTimeoutMs: z.number().int().min(1_000).max(300_000),
  maxBootFailures: z.number().int().min(1).max(10),
  rollbackToVersion: nshSemverSchema.nullable(),
});
export type NshTrialRollbackPolicy = z.infer<typeof nshTrialRollbackPolicySchema>;

export const DEFAULT_NSH_TRIAL_ROLLBACK_POLICY: NshTrialRollbackPolicy = {
  enabled: true,
  healthCheckTimeoutMs: 30_000,
  maxBootFailures: 2,
  rollbackToVersion: null,
};

export const nshpkgArtifactSchema = z.strictObject({
  format: z.literal('nshpkg'),
  filename: z
    .string()
    .min(1)
    .refine((value) => value.endsWith('.nshpkg'), 'artifact filename must end with .nshpkg'),
  url: z.string().url(),
  sizeBytes: z.number().int().positive(),
  sha256: nshSha256Schema,
  signature: nshSignatureSchema,
  minShellVersion: nshSemverSchema.optional(),
});
export type NshpkgArtifact = z.infer<typeof nshpkgArtifactSchema>;

export const nshDeltaArtifactSchema = z.strictObject({
  format: z.literal('nsh-delta'),
  fromVersion: nshSemverSchema,
  filename: z.string().min(1),
  url: z.string().url(),
  sizeBytes: z.number().int().positive(),
  sha256: nshSha256Schema,
  signature: nshSignatureSchema,
});
export type NshDeltaArtifact = z.infer<typeof nshDeltaArtifactSchema>;

export const nshUpdaterPlatformEntrySchema = z.strictObject({
  full: nshpkgArtifactSchema,
  deltas: z.array(nshDeltaArtifactSchema).default([]),
});
export type NshUpdaterPlatformEntry = z.infer<typeof nshUpdaterPlatformEntrySchema>;

export const nshUpdaterManifestSchema = z.strictObject({
  schemaVersion: z.literal(1),
  channel: nshUpdaterChannelSchema,
  version: nshSemverSchema,
  publishedAt: z.string().datetime({ offset: true }),
  notes: z.string().max(16_384).default(''),
  codesign: nshCodesignMetadataSchema,
  trialRollback: nshTrialRollbackPolicySchema,
  allowDowngrade: z.boolean().default(false),
  platforms: z
    .partialRecord(nshUpdaterPlatformSchema, nshUpdaterPlatformEntrySchema)
    .refine(
      (record) => Object.keys(record).length > 0,
      'manifest must include at least one platform',
    ),
});
export type NshUpdaterManifest = z.infer<typeof nshUpdaterManifestSchema>;

export function parseNshUpdaterManifest(raw: unknown) {
  return nshUpdaterManifestSchema.safeParse(raw);
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function resolveNshUpdaterFeedUrls(opts: {
  channel: NshUpdaterChannel;
  platform: NshUpdaterPlatform;
  baseUrl?: string;
  envOverride?: string | null;
}): string[] {
  const override = opts.envOverride?.trim();
  if (override !== undefined && override.length > 0) {
    return [override];
  }
  const base = stripTrailingSlashes(
    opts.baseUrl ?? `${DEFAULT_NSH_FEED_BASE_URL}/nsh-${opts.channel}`,
  );
  return [
    `${base}/nsh-latest-${opts.channel}-${opts.platform}.json`,
    `${base}/nsh-latest-${opts.channel}.json`,
  ];
}

export type NshUpdateSelectionResult =
  | {
      ok: true;
      kind: 'delta';
      artifact: NshDeltaArtifact;
      isDowngrade: false;
    }
  | {
      ok: true;
      kind: 'full';
      artifact: NshpkgArtifact;
      isDowngrade: boolean;
    }
  | {
      ok: false;
      reason:
        | 'unsupported-platform'
        | 'invalid-current-version'
        | 'up-to-date'
        | 'downgrade-rejected';
    };

export function selectNshUpdateArtifact(
  manifest: NshUpdaterManifest,
  platform: NshUpdaterPlatform,
  currentVersion: string,
  opts?: { allowDowngrade?: boolean },
): NshUpdateSelectionResult {
  const entry = manifest.platforms[platform];
  if (entry === undefined) {
    return { ok: false, reason: 'unsupported-platform' };
  }
  if (semver.valid(currentVersion) !== currentVersion) {
    return { ok: false, reason: 'invalid-current-version' };
  }
  const cmp = semver.compare(manifest.version, currentVersion);
  if (cmp === 0) {
    return { ok: false, reason: 'up-to-date' };
  }
  if (cmp < 0) {
    if (opts?.allowDowngrade !== true) {
      return { ok: false, reason: 'downgrade-rejected' };
    }
    return { ok: true, kind: 'full', artifact: entry.full, isDowngrade: true };
  }
  const matchingDelta = entry.deltas.find((delta) => delta.fromVersion === currentVersion);
  if (matchingDelta !== undefined) {
    return { ok: true, kind: 'delta', artifact: matchingDelta, isDowngrade: false };
  }
  return { ok: true, kind: 'full', artifact: entry.full, isDowngrade: false };
}
