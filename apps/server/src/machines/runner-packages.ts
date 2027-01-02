import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  RUNNER_PROTOCOL_VERSION,
  type RunnerReleaseManifest,
  runnerReleaseManifestSchema,
} from '@cairn/shared';

export const RUNNER_FEED_PREFIX = '/runner-feed';
export const RUNNER_FEED_TAG = 'runner-artifacts';
export const RUNNER_MANIFEST_NAME = 'runner-latest.json';
export const RUNNER_PACKAGES_DIR_NAME = 'runner-packages';
export const RUNNER_ARCHIVE_NAME = /^cairn-runner-[0-9A-Za-z.+-]+\.tar\.gz$/;

export function runnerFeedBase(origin: string): string {
  return `${origin}${RUNNER_FEED_PREFIX}`;
}

export type RunnerPackages =
  | { ok: true; manifest: RunnerReleaseManifest }
  | { ok: false; reason: 'missing' | 'invalid' | 'protocol-mismatch' };

/** The packages this server builds and serves; refuses ones built for another runner protocol. */
export function readRunnerPackages(dir: string | null | undefined): RunnerPackages {
  if (dir == null) return { ok: false, reason: 'missing' };
  const file = join(dir, RUNNER_MANIFEST_NAME);
  if (!existsSync(file)) return { ok: false, reason: 'missing' };
  let parsed: ReturnType<typeof runnerReleaseManifestSchema.safeParse>;
  try {
    parsed = runnerReleaseManifestSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  if (parsed.data.protocol !== RUNNER_PROTOCOL_VERSION) {
    return { ok: false, reason: 'protocol-mismatch' };
  }
  return { ok: true, manifest: parsed.data };
}
