import { createHash } from 'node:crypto';
import { mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  RUNNER_PROTOCOL_VERSION,
  type RunnerReleaseManifest,
  resolveUpdateFeedBase,
  runnerReleaseManifestSchema,
} from '@cairn/shared';
import {
  RUNNER_ARCHIVE_NAME,
  RUNNER_FEED_TAG,
  RUNNER_MANIFEST_NAME,
  type RunnerPackages,
} from './runner-packages.js';

const MANIFEST_TIMEOUT_MS = 15_000;
const ARCHIVE_TIMEOUT_MS = 60_000;

function resolveUpstreamBase(upstreamBase?: string): string {
  if (upstreamBase !== undefined && upstreamBase.trim() !== '') {
    return upstreamBase.trim().replace(/\/+$/, '');
  }
  const { releasesBase } = resolveUpdateFeedBase(process.env);
  return `${releasesBase}/download/${RUNNER_FEED_TAG}`;
}

function writeAtomically(targetPath: string, data: string | Uint8Array): void {
  const part = `${targetPath}.${process.pid}.${Date.now()}.part`;
  try {
    writeFileSync(part, data);
    renameSync(part, targetPath);
  } catch (error) {
    rmSync(part, { force: true });
    throw error;
  }
}

export async function hydrateRunnerManifest(opts: {
  dir: string | null | undefined;
  fetchImpl?: typeof fetch | undefined;
  upstreamBase?: string | undefined;
}): Promise<RunnerPackages> {
  if (opts.dir == null) return { ok: false, reason: 'missing' };
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const base = resolveUpstreamBase(opts.upstreamBase);
  let raw: unknown;
  try {
    const response = await fetchFn(`${base}/${RUNNER_MANIFEST_NAME}`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(MANIFEST_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, reason: 'missing' };
    raw = await response.json();
  } catch {
    return { ok: false, reason: 'missing' };
  }
  const parsed = runnerReleaseManifestSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  if (parsed.data.protocol !== RUNNER_PROTOCOL_VERSION) {
    return { ok: false, reason: 'protocol-mismatch' };
  }
  try {
    mkdirSync(opts.dir, { recursive: true });
    writeAtomically(
      join(opts.dir, RUNNER_MANIFEST_NAME),
      `${JSON.stringify(parsed.data, null, 2)}\n`,
    );
  } catch {
    return { ok: false, reason: 'missing' };
  }
  return { ok: true, manifest: parsed.data };
}

export async function hydrateRunnerArchive(opts: {
  dir: string;
  entry: RunnerReleaseManifest['files'][string];
  fetchImpl?: typeof fetch | undefined;
  upstreamBase?: string | undefined;
}): Promise<{ ok: true; path: string } | { ok: false; reason: 'missing' | 'hash-mismatch' }> {
  if (!RUNNER_ARCHIVE_NAME.test(opts.entry.name)) {
    return { ok: false, reason: 'missing' };
  }
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  const base = resolveUpstreamBase(opts.upstreamBase);
  let bytes: Buffer;
  try {
    const response = await fetchFn(`${base}/${opts.entry.name}`, {
      signal: AbortSignal.timeout(ARCHIVE_TIMEOUT_MS),
    });
    if (!response.ok) return { ok: false, reason: 'missing' };
    bytes = Buffer.from(await response.arrayBuffer());
  } catch {
    return { ok: false, reason: 'missing' };
  }
  const actualSha = createHash('sha256').update(bytes).digest('hex');
  if (actualSha !== opts.entry.sha256.toLowerCase()) {
    return { ok: false, reason: 'hash-mismatch' };
  }
  const target = join(opts.dir, opts.entry.name);
  try {
    mkdirSync(opts.dir, { recursive: true });
    writeAtomically(target, bytes);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  return { ok: true, path: target };
}
