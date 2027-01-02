import { createHash, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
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

const inflightHydrations = new Map<string, Promise<RunnerPackages>>();

function atomicWrite(targetPath: string, data: string | Buffer): void {
  const tmpPath = `${targetPath}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmpPath, data);
    renameSync(tmpPath, targetPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
}

async function fetchAndPersistManifest(
  dir: string,
  upstreamBase: string,
  fetchImpl: typeof fetch,
): Promise<RunnerPackages> {
  const url = `${upstreamBase.replace(/\/+$/, '')}/download/${RUNNER_FEED_TAG}/${RUNNER_MANIFEST_NAME}`;
  let res: Response;
  try {
    res = await fetchImpl(url);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  if (!res.ok) return { ok: false, reason: 'missing' };
  let parsed: ReturnType<typeof runnerReleaseManifestSchema.safeParse>;
  try {
    parsed = runnerReleaseManifestSchema.safeParse(await res.json());
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  if (parsed.data.protocol !== RUNNER_PROTOCOL_VERSION) {
    return { ok: false, reason: 'protocol-mismatch' };
  }
  mkdirSync(dir, { recursive: true });
  atomicWrite(join(dir, RUNNER_MANIFEST_NAME), `${JSON.stringify(parsed.data, null, 2)}\n`);
  return { ok: true, manifest: parsed.data };
}

async function fetchAndVerifyArchive(
  dir: string,
  upstreamBase: string,
  fetchImpl: typeof fetch,
  archiveName: string,
  expectedSha256: string,
): Promise<'ok' | 'missing' | 'invalid'> {
  const url = `${upstreamBase.replace(/\/+$/, '')}/download/${RUNNER_FEED_TAG}/${archiveName}`;
  let res: Response;
  try {
    res = await fetchImpl(url);
  } catch {
    return 'missing';
  }
  if (!res.ok) return 'missing';
  const bytes = Buffer.from(await res.arrayBuffer());
  const actualSha256 = createHash('sha256').update(bytes).digest('hex');
  if (actualSha256.toLowerCase() !== expectedSha256.toLowerCase()) {
    return 'invalid';
  }
  mkdirSync(dir, { recursive: true });
  atomicWrite(join(dir, archiveName), bytes);
  return 'ok';
}

export async function hydrateRunnerPackages(opts: {
  dir: string | null | undefined;
  upstreamBase: string | null;
  fetchImpl?: typeof fetch;
  archiveName?: string;
}): Promise<RunnerPackages> {
  const dir = opts.dir;
  const local = readRunnerPackages(dir);
  if (dir == null) return local;
  if (!local.ok && local.reason !== 'missing') return local;
  if (local.ok && (opts.archiveName === undefined || existsSync(join(dir, opts.archiveName)))) {
    return local;
  }
  const upstreamBase = opts.upstreamBase?.trim() ?? '';
  if (upstreamBase === '') return local;
  const key = `${dir}:${opts.archiveName ?? RUNNER_MANIFEST_NAME}`;
  const existing = inflightHydrations.get(key);
  if (existing !== undefined) return existing;
  const run = (async (): Promise<RunnerPackages> => {
    const fetchImpl = opts.fetchImpl ?? fetch;
    const ready = local.ok ? local : await fetchAndPersistManifest(dir, upstreamBase, fetchImpl);
    if (!ready.ok) return ready;
    if (opts.archiveName === undefined || existsSync(join(dir, opts.archiveName))) {
      return ready;
    }
    const entry = Object.values(ready.manifest.files).find(
      (item) => item.name === opts.archiveName,
    );
    if (entry === undefined) return ready;
    const fetched = await fetchAndVerifyArchive(
      dir,
      upstreamBase,
      fetchImpl,
      opts.archiveName,
      entry.sha256,
    );
    if (fetched !== 'ok') {
      return { ok: false, reason: fetched };
    }
    return ready;
  })().finally(() => {
    inflightHydrations.delete(key);
  });
  inflightHydrations.set(key, run);
  return run;
}
