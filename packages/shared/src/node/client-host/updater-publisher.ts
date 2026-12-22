import {
  createHash,
  generateKeyPairSync,
  sign as nodeSign,
  verify as nodeVerify,
} from 'node:crypto';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import semver from 'semver';
import {
  DEFAULT_NSH_CODESIGN_METADATA,
  DEFAULT_NSH_TRIAL_ROLLBACK_POLICY,
  NSH_UPDATER_PLATFORMS,
  type NshDeltaArtifact,
  type NshpkgArtifact,
  type NshSignature,
  type NshTrialRollbackPolicy,
  type NshUpdaterChannel,
  type NshUpdaterManifest,
  type NshUpdaterPlatform,
  type NshUpdaterPlatformEntry,
  nshUpdaterManifestSchema,
  selectNshUpdateArtifact,
} from '../../client-host/updater-manifest.js';

export interface AdHocCodesignCommand {
  command: 'codesign';
  args: ['--force', '--deep', '--sign', '-', string];
  notarized: false;
  requiresDeveloperId: false;
}

export function resolveAdHocCodesignCommand(bundlePath: string): AdHocCodesignCommand {
  return {
    command: 'codesign',
    args: ['--force', '--deep', '--sign', '-', bundlePath],
    notarized: false,
    requiresDeveloperId: false,
  };
}

export function computeSha256Hex(data: Uint8Array | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function computeFileSha256(filePath: string): { sha256: string; sizeBytes: number } {
  const bytes = readFileSync(filePath);
  return { sha256: computeSha256Hex(bytes), sizeBytes: statSync(filePath).size };
}

export function generateEd25519KeyPair(): { publicKeyPem: string; privateKeyPem: string } {
  const pair = generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  return { publicKeyPem: pair.publicKey, privateKeyPem: pair.privateKey };
}

export function canonicalArtifactSigningPayload(opts: {
  channel: NshUpdaterChannel;
  version: string;
  platform: NshUpdaterPlatform;
  format: 'nshpkg' | 'nsh-delta';
  filename: string;
  sha256: string;
  sizeBytes: number;
  fromVersion?: string;
}): string {
  return JSON.stringify({
    channel: opts.channel,
    version: opts.version,
    platform: opts.platform,
    format: opts.format,
    filename: opts.filename,
    sha256: opts.sha256.toLowerCase(),
    sizeBytes: opts.sizeBytes,
    ...(opts.fromVersion === undefined ? {} : { fromVersion: opts.fromVersion }),
  });
}

export function signDigestEd25519(
  payload: Uint8Array | string,
  privateKeyPem: string,
  keyId: string,
): NshSignature {
  const trimmedKey = privateKeyPem.trim();
  if (trimmedKey.length === 0) throw new Error('missing Ed25519 private signing key');
  const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
  return {
    algorithm: 'ed25519',
    keyId,
    value: nodeSign(null, bytes, trimmedKey).toString('base64'),
  };
}

export function verifyDigestEd25519(
  payload: Uint8Array | string,
  signature: NshSignature,
  publicKeyPem: string,
): boolean {
  if (signature.algorithm !== 'ed25519' || signature.value.trim().length === 0) return false;
  try {
    const bytes = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : Buffer.from(payload);
    return nodeVerify(null, bytes, publicKeyPem, Buffer.from(signature.value, 'base64'));
  } catch {
    return false;
  }
}

export interface BuildNshPlatformInput {
  fullFilePath: string;
  minShellVersion?: string;
  deltas?: Array<{ fromVersion: string; filePath: string }>;
}

export interface BuildNshUpdaterManifestInput {
  channel: NshUpdaterChannel;
  version: string;
  publishedAt?: string;
  notes?: string;
  baseUrl: string;
  keyId: string;
  privateKeyPem: string;
  trialRollback?: Partial<NshTrialRollbackPolicy>;
  allowDowngrade?: boolean;
  platforms: Partial<Record<NshUpdaterPlatform, BuildNshPlatformInput>>;
}

function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function buildNshUpdaterManifest(input: BuildNshUpdaterManifestInput): NshUpdaterManifest {
  const baseUrl = stripTrailingSlashes(input.baseUrl);
  const platforms: Partial<Record<NshUpdaterPlatform, NshUpdaterPlatformEntry>> = {};
  for (const platform of NSH_UPDATER_PLATFORMS) {
    const pIn = input.platforms[platform];
    if (pIn === undefined) continue;
    const fullFilename = basename(pIn.fullFilePath);
    const fullDigest = computeFileSha256(pIn.fullFilePath);
    const fullPayload = canonicalArtifactSigningPayload({
      channel: input.channel,
      version: input.version,
      platform,
      format: 'nshpkg',
      filename: fullFilename,
      sha256: fullDigest.sha256,
      sizeBytes: fullDigest.sizeBytes,
    });
    const full: NshpkgArtifact = {
      format: 'nshpkg',
      filename: fullFilename,
      url: `${baseUrl}/${fullFilename}`,
      sizeBytes: fullDigest.sizeBytes,
      sha256: fullDigest.sha256,
      signature: signDigestEd25519(fullPayload, input.privateKeyPem, input.keyId),
      ...(pIn.minShellVersion === undefined ? {} : { minShellVersion: pIn.minShellVersion }),
    };
    const deltas: NshDeltaArtifact[] = (pIn.deltas ?? []).map((d) => {
      const filename = basename(d.filePath);
      const digest = computeFileSha256(d.filePath);
      const payload = canonicalArtifactSigningPayload({
        channel: input.channel,
        version: input.version,
        platform,
        format: 'nsh-delta',
        filename,
        sha256: digest.sha256,
        sizeBytes: digest.sizeBytes,
        fromVersion: d.fromVersion,
      });
      return {
        format: 'nsh-delta',
        fromVersion: d.fromVersion,
        filename,
        url: `${baseUrl}/${filename}`,
        sizeBytes: digest.sizeBytes,
        sha256: digest.sha256,
        signature: signDigestEd25519(payload, input.privateKeyPem, input.keyId),
      };
    });
    platforms[platform] = { full, deltas };
  }
  return nshUpdaterManifestSchema.parse({
    schemaVersion: 1,
    channel: input.channel,
    version: input.version,
    publishedAt: input.publishedAt ?? new Date().toISOString(),
    notes: input.notes ?? '',
    codesign: DEFAULT_NSH_CODESIGN_METADATA,
    trialRollback: { ...DEFAULT_NSH_TRIAL_ROLLBACK_POLICY, ...input.trialRollback },
    allowDowngrade: input.allowDowngrade ?? false,
    platforms,
  });
}

export type VerifyNshArtifactResult =
  | {
      ok: true;
      kind: 'full' | 'delta';
      artifact: NshpkgArtifact | NshDeltaArtifact;
      sha256: string;
    }
  | {
      ok: false;
      reason:
        | 'invalid-manifest'
        | 'unsupported-platform'
        | 'invalid-current-version'
        | 'up-to-date'
        | 'downgrade-rejected'
        | 'missing-signature'
        | 'sha256-mismatch'
        | 'signature-invalid';
      detail: string;
    };

function hasMissingSignature(raw: unknown, platform: NshUpdaterPlatform): boolean {
  if (raw === null || typeof raw !== 'object' || !('platforms' in raw)) return false;
  const platforms = raw.platforms;
  if (platforms === null || typeof platforms !== 'object' || !(platform in platforms)) return false;
  const entry = Reflect.get(platforms, platform);
  if (entry === null || typeof entry !== 'object' || !('full' in entry)) return false;
  const full = Reflect.get(entry, 'full');
  if (full === null || typeof full !== 'object') return false;
  const sig = Reflect.get(full, 'signature');
  if (sig === undefined || sig === null || typeof sig !== 'object') return true;
  const value = Reflect.get(sig, 'value');
  return typeof value !== 'string' || value.trim().length === 0;
}

export function verifyNshUpdaterArtifact(opts: {
  manifest: unknown;
  platform: NshUpdaterPlatform;
  artifactBytes: Uint8Array;
  publicKeyPem: string;
  currentVersion: string;
  allowDowngrade?: boolean;
}): VerifyNshArtifactResult {
  if (hasMissingSignature(opts.manifest, opts.platform)) {
    return {
      ok: false,
      reason: 'missing-signature',
      detail: `artifact signature is missing for platform ${opts.platform}`,
    };
  }
  const parsed = nshUpdaterManifestSchema.safeParse(opts.manifest);
  if (!parsed.success) {
    return {
      ok: false,
      reason: 'invalid-manifest',
      detail: parsed.error.issues.map((issue) => issue.message).join('; '),
    };
  }
  const manifest = parsed.data;
  if (semver.valid(opts.currentVersion) !== opts.currentVersion) {
    return {
      ok: false,
      reason: 'invalid-current-version',
      detail: `invalid current version: ${opts.currentVersion}`,
    };
  }
  const selection = selectNshUpdateArtifact(manifest, opts.platform, opts.currentVersion, {
    allowDowngrade: opts.allowDowngrade,
  });
  if (!selection.ok) {
    return { ok: false, reason: selection.reason, detail: `update rejected: ${selection.reason}` };
  }
  const artifact = selection.artifact;
  const actualSha256 = computeSha256Hex(opts.artifactBytes);
  if (actualSha256 !== artifact.sha256.toLowerCase()) {
    return {
      ok: false,
      reason: 'sha256-mismatch',
      detail: `expected sha256 ${artifact.sha256}, got ${actualSha256}`,
    };
  }
  const payload = canonicalArtifactSigningPayload({
    channel: manifest.channel,
    version: manifest.version,
    platform: opts.platform,
    format: artifact.format,
    filename: artifact.filename,
    sha256: artifact.sha256,
    sizeBytes: artifact.sizeBytes,
    ...(artifact.format === 'nsh-delta' ? { fromVersion: artifact.fromVersion } : {}),
  });
  if (!verifyDigestEd25519(payload, artifact.signature, opts.publicKeyPem)) {
    return {
      ok: false,
      reason: 'signature-invalid',
      detail: `Ed25519 signature verification failed for ${artifact.filename}`,
    };
  }
  return { ok: true, kind: selection.kind, artifact, sha256: actualSha256 };
}

export function writeNshUpdaterManifests(
  outDir: string,
  manifest: NshUpdaterManifest,
): {
  channelManifestPath: string;
  platformManifestPaths: Partial<Record<NshUpdaterPlatform, string>>;
} {
  mkdirSync(outDir, { recursive: true });
  const channelManifestPath = join(outDir, `nsh-latest-${manifest.channel}.json`);
  writeFileSync(channelManifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  const platformManifestPaths: Partial<Record<NshUpdaterPlatform, string>> = {};
  for (const platform of NSH_UPDATER_PLATFORMS) {
    const entry = manifest.platforms[platform];
    if (entry === undefined) continue;
    const platformManifest: NshUpdaterManifest = { ...manifest, platforms: { [platform]: entry } };
    const path = join(outDir, `nsh-latest-${manifest.channel}-${platform}.json`);
    writeFileSync(path, `${JSON.stringify(platformManifest, null, 2)}\n`);
    platformManifestPaths[platform] = path;
  }
  return { channelManifestPath, platformManifestPaths };
}
