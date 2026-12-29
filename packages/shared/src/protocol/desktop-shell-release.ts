import semver from 'semver';
import { z } from 'zod';
import { DESKTOP_RELEASE_TAG_PREFIX, DESKTOP_RELEASES_BASE } from './desktop-release-constants.js';

export interface DesktopUpdate {
  version: string;
  url: string;
  size: number;
  sha256: string;
}

const desktopReleaseFileSchema = z.strictObject({
  name: z.string().regex(/^Cairn-[0-9A-Za-z.+-]+\.(zip|exe)$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const desktopReleaseManifestSchema = z.strictObject({
  version: z.string().refine((value) => semver.valid(value) === value, 'not a semver version'),
  files: z.record(z.string(), desktopReleaseFileSchema),
});

export type DesktopReleaseManifest = z.infer<typeof desktopReleaseManifestSchema>;

export function desktopUpdateFrom(
  manifest: DesktopReleaseManifest,
  currentVersion: string,
  arch: string,
  platform: string = 'darwin',
  releasesBase: string = DESKTOP_RELEASES_BASE,
): DesktopUpdate | null {
  if (!semver.gt(manifest.version, currentVersion)) return null;
  const key = platform === 'win32' ? `win-${arch}` : arch;
  const file = manifest.files[key];
  if (file === undefined) return null;
  return {
    version: manifest.version,
    url: `${releasesBase}/download/${DESKTOP_RELEASE_TAG_PREFIX}${manifest.version}/${file.name}`,
    size: file.size,
    sha256: file.sha256,
  };
}

export interface RunnerUpdate {
  version: string;
  url: string;
  size: number;
  sha256: string;
  name: string;
}

const runnerReleaseFileSchema = z.strictObject({
  name: z.string().regex(/^cairn-runner-[0-9A-Za-z.+-]+\.(tar\.gz|zip)$/),
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

export const runnerReleaseManifestSchema = z.strictObject({
  version: z.string().refine((value) => semver.valid(value) === value, 'not a semver version'),
  tag: z
    .string()
    .regex(/^[A-Za-z0-9._-]+$/)
    .max(128)
    .optional(),
  sha: z
    .string()
    .regex(/^[0-9a-f]{40}$/)
    .optional(),
  publishedAt: z.string().min(1).max(64).optional(),
  protocol: z.number().int().positive().optional(),
  files: z.record(z.string(), runnerReleaseFileSchema),
});

export type RunnerReleaseManifest = z.infer<typeof runnerReleaseManifestSchema>;

export function runnerPlatformKey(platform: string, arch: string): string {
  const os = platform === 'win32' ? 'win' : platform;
  return `${os}-${arch}`;
}

export function isHotStampRunnerVersion(version: string | null | undefined): boolean {
  if (version == null) return false;
  const parsed = semver.valid(version);
  return parsed?.startsWith('0.2.0-hot.') ?? false;
}

export function runnerUpdateFrom(
  manifest: RunnerReleaseManifest,
  currentVersion: string | null,
  arch: string,
  platform: string = typeof process !== 'undefined' ? process.platform : '',
  releasesBase: string = DESKTOP_RELEASES_BASE,
): RunnerUpdate | null {
  if (currentVersion !== null && currentVersion !== '0.0.0') {
    const parsedCurrent = semver.valid(currentVersion);
    if (parsedCurrent === null) return null;
    const escapingHotStamp =
      isHotStampRunnerVersion(parsedCurrent) && !isHotStampRunnerVersion(manifest.version);
    if (!escapingHotStamp && !semver.gt(manifest.version, parsedCurrent)) return null;
  }
  const file = manifest.files[runnerPlatformKey(platform, arch)];
  if (file === undefined) return null;
  const tag = manifest.tag ?? `${DESKTOP_RELEASE_TAG_PREFIX}${manifest.version}`;
  return {
    version: manifest.version,
    url: `${releasesBase}/download/${tag}/${file.name}`,
    size: file.size,
    sha256: file.sha256,
    name: file.name,
  };
}
