import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import {
  compareManagedVersions,
  isNewerManagedVersion,
  type ManagedUpdateRuntime,
  type RuntimeUpdateStatus,
} from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import {
  FIRST_RUN_VERSION_PROBE_TIMEOUT_MS,
  sha256File,
  unsafeManagedVersion,
} from '@cairn/shared/managed-bin';
import { z } from 'zod';
import { childEnv } from '../machine/child-env.js';
import { ensurePrivateDir } from '../machine/private-fs.js';
import { contains } from './path-contains.js';

const LOCK_STALE_MS = 15 * 60_000;
export const DEFAULT_UPDATE_CHECK_INTERVAL_MS = 60 * 60_000;
export const PROVIDER_UPDATE_CHECKS_ENV = 'CAIRN_PROVIDER_UPDATE_CHECKS';

const installMarkerSchema = z.object({
  runtime: z.string().optional(),
  version: z.string(),
  url: z.string(),
  archiveSha256: z.string().optional(),
  archiveSha512: z.string().optional(),
  tarballSha1: z.string().optional(),
  binRelPath: z.string(),
  binSha256: z.string(),
  args: z.array(z.string()).default([]),
  installedAt: z.number(),
});
type InstallMarker = z.infer<typeof installMarkerSchema>;

export interface ManagedRuntimeInstall {
  version: string;
  command: string;
  args: string[];
  binPath: string;
  versionDir: string | null;
  source: 'managed' | 'bundled' | 'override';
  home?: string;
}

export interface ManagedRuntimeLease extends ManagedRuntimeInstall {
  release(): void;
}

export interface ManagedRuntimeSeed {
  version: string | null;
  command: string;
  args: string[];
  binPath: string;
  source: 'bundled' | 'override';
}

export interface ManagedRuntimeRelease {
  version: string;
  url: string;
}

export interface ManagedRuntimeStaged {
  binRelPath: string;
  args: string[];
  runtime?: string;
  archiveSha256?: string;
  archiveSha512?: string;
  tarballSha1?: string;
}

export interface ManagedRuntimeValidationInput {
  version: string;
  stagingDir: string;
  binPath: string;
  command: string;
  args: string[];
}

export type ManagedRuntimeValidationResult = { ok: true } | { ok: false; reason: string };

export interface ManagedRuntimeChannelContext {
  root: string;
  fetchImpl: typeof fetch;
  log: (message: string) => void;
}

export interface ManagedRuntimeChannel<
  TRelease extends ManagedRuntimeRelease = ManagedRuntimeRelease,
> {
  readonly id:
    | ManagedUpdateRuntime
    | 'antigravity'
    | 'cua-driver'
    | 'agent-browser'
    | 'chrome-for-testing';
  readonly defaultArgs: readonly string[];
  resolveRelease(
    ctx: ManagedRuntimeChannelContext,
    opts?: { useCache?: boolean },
  ): Promise<TRelease | null>;
  stage(
    release: TRelease,
    stagingDir: string,
    ctx: ManagedRuntimeChannelContext,
  ): Promise<ManagedRuntimeStaged>;
  launchFor(binPath: string, args: readonly string[]): { command: string; args: string[] };
  validate(
    staged: ManagedRuntimeValidationInput,
    ctx: ManagedRuntimeChannelContext,
  ): Promise<ManagedRuntimeValidationResult>;
  acceptMarker?(marker: { runtime?: string; version: string }): boolean;
}

export interface ManagedRuntime {
  current(): ManagedRuntimeInstall | null;
  acquire(): ManagedRuntimeLease | null;
  status(): RuntimeUpdateStatus;
  lastError(): string | null;
  ensure(): Promise<ManagedRuntimeInstall | null>;
  checkForUpdate(opts?: { force?: boolean }): Promise<RuntimeUpdateStatus>;
  autoUpdate(opts?: { force?: boolean }): Promise<RuntimeUpdateStatus>;
  update(): Promise<ManagedRuntimeInstall | null>;
}

export interface ManagedRuntimeOptions {
  root: string;
  home?: string;
  fetchImpl?: typeof fetch;
  log?: (message: string) => void;
  updateChecksEnabled?: () => boolean;
  checkIntervalMs?: number;
  resolveSeed?: () => ManagedRuntimeSeed | null;
  onChange?: () => void;
  now?: () => number;
  validateOverride?: (
    staged: ManagedRuntimeValidationInput,
  ) => Promise<ManagedRuntimeValidationResult>;
}

export function defaultUpdateChecksEnabled(): boolean {
  return process.env[PROVIDER_UPDATE_CHECKS_ENV] !== '0';
}

function markerOf(versionDir: string): InstallMarker | null {
  try {
    return installMarkerSchema.parse(
      JSON.parse(readFileSync(join(versionDir, '.install-complete'), 'utf8')),
    );
  } catch {
    return null;
  }
}

function invalidRelativePath(relPath: string): boolean {
  return (
    relPath === '' ||
    isAbsolute(relPath) ||
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    relPath.split(/[/\\]/).includes('..')
  );
}

export function createManagedRuntime<TRelease extends ManagedRuntimeRelease>(
  channel: ManagedRuntimeChannel<TRelease>,
  options: ManagedRuntimeOptions,
): ManagedRuntime {
  const { root } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const log = options.log ?? (() => {});
  const updateChecksEnabled = options.updateChecksEnabled ?? defaultUpdateChecksEnabled;
  const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_UPDATE_CHECK_INTERVAL_MS;
  const now = options.now ?? (() => Date.now());
  const ctx: ManagedRuntimeChannelContext = { root, fetchImpl, log };

  const leases = new Map<string, number>();
  let availableVersion: string | null = null;
  let lastFailedVersion: string | null = null;
  let lastError: string | null = null;
  let phase: 'idle' | 'updating' | 'failed' = 'idle';
  let lastCheckedAt = 0;
  let pendingEnsure: Promise<ManagedRuntimeInstall | null> | null = null;
  let pendingCheck: Promise<RuntimeUpdateStatus> | null = null;
  let pendingAutoUpdate: Promise<RuntimeUpdateStatus> | null = null;
  let pendingUpdate: Promise<ManagedRuntimeInstall | null> | null = null;

  function installFor(versionDir: string): ManagedRuntimeInstall | null {
    const marker = markerOf(versionDir);
    if (marker === null || invalidRelativePath(marker.binRelPath)) return null;
    if (channel.acceptMarker !== undefined && !channel.acceptMarker(marker)) return null;
    const binPath = join(versionDir, marker.binRelPath);
    try {
      if (!contains(realpathSync(versionDir), realpathSync(binPath))) return null;
      if (sha256File(binPath) !== marker.binSha256.toLowerCase()) return null;
    } catch {
      return null;
    }
    if (options.home !== undefined) ensurePrivateDir(options.home);
    const launch = channel.launchFor(binPath, marker.args);
    return {
      version: marker.version,
      command: launch.command,
      args: launch.args,
      binPath,
      versionDir,
      source: 'managed',
      ...(options.home !== undefined ? { home: options.home } : {}),
    };
  }

  function managedCurrent(): ManagedRuntimeInstall | null {
    try {
      const pointer = JSON.parse(readFileSync(join(root, 'current.json'), 'utf8')) as {
        version?: unknown;
      };
      if (typeof pointer.version === 'string' && !unsafeManagedVersion(pointer.version)) {
        const found = installFor(join(root, 'versions', pointer.version));
        if (found !== null) return found;
      }
    } catch (err) {
      warnFsError('failed to read current.json pointer', { channel: channel.id }, err);
    }
    const versionsDir = join(root, 'versions');
    try {
      const versions = readdirSync(versionsDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !unsafeManagedVersion(entry.name))
        .map((entry) => entry.name)
        .sort((a, b) => compareManagedVersions(b, a));
      for (const version of versions) {
        const found = installFor(join(versionsDir, version));
        if (found !== null) return found;
      }
    } catch (err) {
      warnFsError(
        'failed to scan managed versions directory',
        { channel: channel.id, versionsDir },
        err,
      );
    }
    return null;
  }

  function current(): ManagedRuntimeInstall | null {
    const seed = options.resolveSeed?.() ?? null;
    if (seed?.source === 'override') {
      return {
        version: seed.version ?? '',
        command: seed.command,
        args: [...seed.args],
        binPath: seed.binPath,
        versionDir: null,
        source: 'override',
        ...(options.home !== undefined ? { home: options.home } : {}),
      };
    }
    const managed = managedCurrent();
    if (
      managed !== null &&
      (seed === null ||
        seed.version === null ||
        isNewerManagedVersion(managed.version, seed.version))
    ) {
      return managed;
    }
    if (seed !== null) {
      return {
        version: seed.version ?? '',
        command: seed.command,
        args: [...seed.args],
        binPath: seed.binPath,
        versionDir: null,
        source: 'bundled',
        ...(options.home !== undefined ? { home: options.home } : {}),
      };
    }
    return managed;
  }

  function pruneInactiveVersions(): void {
    const activeDir = managedCurrent()?.versionDir;
    const versionsDir = join(root, 'versions');
    let entries: string[];
    try {
      entries = readdirSync(versionsDir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const dir = join(versionsDir, entry);
      if (dir === activeDir) continue;
      if ((leases.get(dir) ?? 0) > 0) continue;
      try {
        try {
          chmodSync(dir, 0o700);
        } catch (err) {
          warnFsError('failed to chmod inactive version dir', { channel: channel.id, dir }, err);
        }
        rmSync(dir, { recursive: true, force: true });
      } catch (err) {
        warnFsError(
          'failed to prune inactive version dir',
          { channel: channel.id, dir },
          err,
          false,
        );
      }
    }
  }

  function acquire(): ManagedRuntimeLease | null {
    const install = current();
    if (install === null) return null;
    const leasedDir = install.versionDir;
    if (leasedDir !== null) {
      leases.set(leasedDir, (leases.get(leasedDir) ?? 0) + 1);
    }
    let released = false;
    return {
      ...install,
      release() {
        if (released) return;
        released = true;
        if (leasedDir === null) return;
        const remaining = (leases.get(leasedDir) ?? 1) - 1;
        if (remaining > 0) {
          leases.set(leasedDir, remaining);
          return;
        }
        leases.delete(leasedDir);
        if (leasedDir !== managedCurrent()?.versionDir) {
          pruneInactiveVersions();
        }
      },
    };
  }

  function status(): RuntimeUpdateStatus {
    const active = current();
    const installedVersion = active !== null && active.version !== '' ? active.version : null;
    const available =
      active?.source === 'override' || availableVersion === null
        ? null
        : installedVersion === null || isNewerManagedVersion(availableVersion, installedVersion)
          ? availableVersion
          : null;
    return {
      installedVersion,
      availableVersion: available,
      phase,
    };
  }

  function writeCurrentPointer(version: string): void {
    mkdirSync(root, { recursive: true });
    const tmp = join(root, `.current-${randomUUID()}.tmp`);
    writeFileSync(tmp, `${JSON.stringify({ version })}\n`, { mode: 0o600 });
    renameSync(tmp, join(root, 'current.json'));
  }

  async function withLock<T>(
    fn: () => Promise<T>,
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const lock = join(root, '.install.lock');
    const owner = randomUUID();
    const ownerFile = join(lock, 'owner');
    mkdirSync(root, { recursive: true });
    try {
      try {
        if (now() - statSync(lock).mtimeMs > LOCK_STALE_MS) {
          const evicted = join(root, `.install.lock.stale-${randomUUID()}`);
          renameSync(lock, evicted);
          rmSync(evicted, { recursive: true, force: true });
        }
      } catch (err) {
        warnFsError(
          'failed to inspect or evict stale install lock',
          { channel: channel.id, lock },
          err,
        );
      }
      mkdirSync(lock);
      writeFileSync(ownerFile, owner, { mode: 0o600 });
    } catch {
      return { acquired: false };
    }
    try {
      try {
        for (const entry of readdirSync(root)) {
          if (!entry.startsWith('.staging-')) continue;
          const stale = join(root, entry);
          try {
            chmodSync(stale, 0o700);
          } catch (err) {
            warnFsError('failed to chmod stale staging dir', { channel: channel.id, stale }, err);
          }
          try {
            rmSync(stale, { recursive: true, force: true });
          } catch (err) {
            warnFsError(
              'failed to remove stale staging dir',
              { channel: channel.id, stale },
              err,
              false,
            );
          }
        }
      } catch (err) {
        warnFsError(
          'failed to scan root for stale staging dirs',
          { channel: channel.id, root },
          err,
        );
      }
      return { acquired: true, value: await fn() };
    } finally {
      try {
        if (readFileSync(ownerFile, 'utf8') === owner) {
          rmSync(lock, { recursive: true, force: true });
        }
      } catch (err) {
        warnFsError('failed to release install lock', { channel: channel.id, lock }, err);
      }
    }
  }

  async function validateStaged(
    input: ManagedRuntimeValidationInput,
  ): Promise<ManagedRuntimeValidationResult> {
    if (options.validateOverride !== undefined) return options.validateOverride(input);
    return channel.validate(input, ctx);
  }

  async function stageAndActivate(
    release: TRelease,
  ): Promise<{ ok: true; install: ManagedRuntimeInstall } | { ok: false; error: string }> {
    if (unsafeManagedVersion(release.version)) {
      return { ok: false, error: `${channel.id} release version is unsafe: ${release.version}` };
    }
    const versionDir = join(root, 'versions', release.version);
    const existing = installFor(versionDir);
    if (existing !== null) {
      const checked = await validateStaged({
        version: release.version,
        stagingDir: versionDir,
        binPath: existing.binPath,
        command: existing.command,
        args: existing.args,
      });
      if (!checked.ok) {
        return { ok: false, error: checked.reason };
      }
      writeCurrentPointer(release.version);
      pruneInactiveVersions();
      return { ok: true, install: existing };
    }

    mkdirSync(root, { recursive: true });
    const staging = mkdtempSync(join(root, '.staging-'));
    try {
      log(`downloading ${channel.id} ${release.version}…`);
      const staged = await channel.stage(release, staging, ctx);
      if (invalidRelativePath(staged.binRelPath)) {
        throw new Error(`${channel.id} staged binary path is invalid`);
      }
      const stagedBin = join(staging, staged.binRelPath);
      if (!lstatSync(stagedBin).isFile()) {
        throw new Error(`${channel.id} staged binary is not a regular file`);
      }
      if (!contains(realpathSync(staging), realpathSync(stagedBin))) {
        throw new Error(`${channel.id} staged binary escapes staging directory`);
      }
      const launch = channel.launchFor(stagedBin, staged.args);
      const checked = await validateStaged({
        version: release.version,
        stagingDir: staging,
        binPath: stagedBin,
        command: launch.command,
        args: launch.args,
      });
      if (!checked.ok) {
        throw new Error(checked.reason);
      }
      const marker: InstallMarker = {
        ...(staged.runtime !== undefined ? { runtime: staged.runtime } : {}),
        version: release.version,
        url: release.url,
        ...(staged.archiveSha256 !== undefined ? { archiveSha256: staged.archiveSha256 } : {}),
        ...(staged.archiveSha512 !== undefined ? { archiveSha512: staged.archiveSha512 } : {}),
        ...(staged.tarballSha1 !== undefined ? { tarballSha1: staged.tarballSha1 } : {}),
        binRelPath: staged.binRelPath,
        binSha256: sha256File(stagedBin),
        args: staged.args,
        installedAt: now(),
      };
      const markerPending = join(staging, '.install-complete.pending');
      writeFileSync(markerPending, `${JSON.stringify(marker)}\n`, { flag: 'wx', mode: 0o600 });
      renameSync(markerPending, join(staging, '.install-complete'));
      if ((leases.get(versionDir) ?? 0) > 0) {
        throw new Error(
          `${channel.id} ${release.version} directory is leased by a running session`,
        );
      }
      mkdirSync(join(root, 'versions'), { recursive: true });
      try {
        chmodSync(versionDir, 0o700);
      } catch (err) {
        warnFsError(
          'failed to chmod target version dir before activation',
          { channel: channel.id, versionDir },
          err,
        );
      }
      rmSync(versionDir, { recursive: true, force: true });
      renameSync(staging, versionDir);
      writeCurrentPointer(release.version);
      pruneInactiveVersions();
      const verified = installFor(versionDir);
      if (verified === null) {
        throw new Error(`${channel.id} ${release.version} failed verification after activation`);
      }
      log(`${channel.id} ${release.version} installed`);
      return { ok: true, install: verified };
    } catch (error) {
      rmSync(staging, { recursive: true, force: true });
      const message = error instanceof Error ? error.message : String(error);
      log(`${channel.id} install failed: ${message}`);
      return { ok: false, error: message };
    }
  }

  async function ensureImpl(): Promise<ManagedRuntimeInstall | null> {
    const existing = current();
    if (existing !== null) {
      lastError = null;
      return existing;
    }
    const release = await channel.resolveRelease(ctx, { useCache: true });
    if (release === null) {
      lastError = `${channel.id} has no pinned build for this platform`;
      return current();
    }
    const locked = await withLock(() => stageAndActivate(release));
    if (locked.acquired && locked.value.ok) {
      if (availableVersion === release.version) availableVersion = null;
      lastFailedVersion = null;
      lastError = null;
      phase = 'idle';
      options.onChange?.();
      return locked.value.install;
    }
    if (locked.acquired && !locked.value.ok) {
      lastError = locked.value.error;
      phase = 'failed';
      options.onChange?.();
    }
    return installFor(join(root, 'versions', release.version)) ?? current();
  }

  async function checkForUpdateImpl(opts?: { force?: boolean }): Promise<RuntimeUpdateStatus> {
    const seed = options.resolveSeed?.() ?? null;
    if (seed?.source === 'override' || !updateChecksEnabled()) {
      if (availableVersion !== null) {
        availableVersion = null;
        options.onChange?.();
      }
      return status();
    }
    if (!opts?.force && lastCheckedAt > 0 && now() - lastCheckedAt < checkIntervalMs) {
      return status();
    }
    lastCheckedAt = now();
    const release = await channel.resolveRelease(ctx, { useCache: false });
    if (release === null) return status();
    const active = current();
    const activeVersion = active !== null && active.version !== '' ? active.version : null;
    const nextAvailable =
      activeVersion === null || isNewerManagedVersion(release.version, activeVersion)
        ? release.version
        : null;
    if (nextAvailable !== availableVersion) {
      availableVersion = nextAvailable;
      options.onChange?.();
    }
    return status();
  }

  async function applyRelease(release: TRelease): Promise<ManagedRuntimeInstall | null> {
    availableVersion = release.version;
    phase = 'updating';
    options.onChange?.();
    const locked = await withLock(() => stageAndActivate(release));
    if (!locked.acquired) {
      phase = 'idle';
      options.onChange?.();
      return current();
    }
    if (!locked.value.ok) {
      availableVersion = release.version;
      lastFailedVersion = release.version;
      lastError = locked.value.error;
      phase = 'failed';
      options.onChange?.();
      return null;
    }
    availableVersion = null;
    lastFailedVersion = null;
    lastError = null;
    phase = 'idle';
    options.onChange?.();
    return locked.value.install;
  }

  async function autoUpdateImpl(opts?: { force?: boolean }): Promise<RuntimeUpdateStatus> {
    const seed = options.resolveSeed?.() ?? null;
    if (seed?.source === 'override' || !updateChecksEnabled()) {
      if (availableVersion !== null) {
        availableVersion = null;
        options.onChange?.();
      }
      return status();
    }
    if (!opts?.force && lastCheckedAt > 0 && now() - lastCheckedAt < checkIntervalMs) {
      return status();
    }
    lastCheckedAt = now();
    const release = await channel.resolveRelease(ctx, { useCache: false });
    if (release === null) return status();
    const active = current();
    const activeVersion = active !== null && active.version !== '' ? active.version : null;
    if (activeVersion !== null && !isNewerManagedVersion(release.version, activeVersion)) {
      if (availableVersion !== null || lastFailedVersion !== null || phase !== 'idle') {
        availableVersion = null;
        lastFailedVersion = null;
        phase = 'idle';
        options.onChange?.();
      }
      return status();
    }
    if (!opts?.force && lastFailedVersion === release.version) {
      return status();
    }
    await applyRelease(release);
    return status();
  }

  async function updateImpl(): Promise<ManagedRuntimeInstall | null> {
    const seed = options.resolveSeed?.() ?? null;
    if (seed?.source === 'override') return current();
    const release = await channel.resolveRelease(ctx, { useCache: false });
    if (release === null) {
      lastError = `${channel.id} has no pinned build for this platform`;
      phase = 'failed';
      options.onChange?.();
      return null;
    }
    const active = current();
    const activeVersion = active !== null && active.version !== '' ? active.version : null;
    if (activeVersion !== null && !isNewerManagedVersion(release.version, activeVersion)) {
      availableVersion = null;
      lastFailedVersion = null;
      lastError = null;
      phase = 'idle';
      options.onChange?.();
      return active;
    }
    return applyRelease(release);
  }

  return {
    current,
    acquire,
    status,
    lastError: () => lastError,
    ensure: () => (pendingEnsure ??= ensureImpl().finally(() => (pendingEnsure = null))),
    checkForUpdate: (opts) =>
      (pendingCheck ??= checkForUpdateImpl(opts).finally(() => (pendingCheck = null))),
    autoUpdate: (opts) =>
      (pendingAutoUpdate ??= autoUpdateImpl(opts).finally(() => (pendingAutoUpdate = null))),
    update: () => (pendingUpdate ??= updateImpl().finally(() => (pendingUpdate = null))),
  };
}

const exec = promisify(execFile);

export const DOWNLOAD_TIMEOUT_MS = 120_000;
const MAX_REDIRECTS = 5;
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;
const VERSION_PATTERN = /(?<!\d)\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?/;

function parseReportedVersion(stdout: string): string | null {
  const match = VERSION_PATTERN.exec(stdout);
  return match ? match[0] : null;
}

function trustedHttpsUrl(url: string, host?: string, allowLoopbackHttp = false): boolean {
  try {
    const parsed = new URL(url);
    const protocolAllowed =
      parsed.protocol === 'https:' ||
      (allowLoopbackHttp && parsed.protocol === 'http:' && isLoopbackHost(parsed.hostname));
    if (!protocolAllowed) return false;
    return host === undefined || parsed.hostname === host;
  } catch {
    return false;
  }
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Buffer> {
  const lengthHeader = response.headers.get('content-length');
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`response exceeds ${maxBytes} byte limit`);
    }
  }
  if (response.body === null) {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new Error(`response exceeds ${maxBytes} byte limit`);
    return buf;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        throw new Error(`response exceeds ${maxBytes} byte limit`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total);
}

export async function safeFetch(
  fetchImpl: typeof fetch,
  url: string,
  opts: {
    timeoutMs: number;
    allowedHost?: string;
    maxBytes: number;
    allowLoopbackHttp?: boolean;
  },
): Promise<{ status: number; ok: boolean; bytes: Buffer }> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    if (!trustedHttpsUrl(current, opts.allowedHost, opts.allowLoopbackHttp)) {
      throw new Error(`untrusted url: ${current}`);
    }
    const response = await fetchImpl(current, {
      redirect: 'manual',
      signal: AbortSignal.timeout(opts.timeoutMs),
    });
    if (
      response.url !== '' &&
      !trustedHttpsUrl(response.url, opts.allowedHost, opts.allowLoopbackHttp)
    ) {
      throw new Error(`untrusted redirect destination: ${response.url}`);
    }
    if (
      response.status === 301 ||
      response.status === 302 ||
      response.status === 303 ||
      response.status === 307 ||
      response.status === 308
    ) {
      const location = response.headers.get('location');
      if (location === null) throw new Error(`redirect without location: HTTP ${response.status}`);
      current = new URL(location, current).toString();
      continue;
    }
    if (!response.ok) {
      return { status: response.status, ok: false, bytes: Buffer.alloc(0) };
    }
    const bytes = await readBoundedBytes(response, opts.maxBytes);
    return { status: response.status, ok: true, bytes };
  }
  throw new Error('too many redirects');
}

export async function runVersionValidation(
  command: string,
  args: readonly string[],
  expectedVersion: string,
): Promise<ManagedRuntimeValidationResult> {
  const scratch = mkdtempSync(join(tmpdir(), 'cairn-rt-validate-'));
  try {
    const env = childEnv({
      HOME: scratch,
      XDG_CONFIG_HOME: join(scratch, 'config'),
      XDG_DATA_HOME: join(scratch, 'data'),
      XDG_CACHE_HOME: join(scratch, 'cache'),
      XDG_STATE_HOME: join(scratch, 'state'),
      CLAUDE_CONFIG_DIR: join(scratch, 'claude'),
      GEMINI_CLI_HOME: join(scratch, 'gemini'),
      SSH_AUTH_SOCK: '',
      SSH_AGENT_PID: '',
      OTEL_SDK_DISABLED: 'true',
      CLAUDE_CODE_ENABLE_TELEMETRY: '0',
    });
    const { stdout } = await exec(command, [...args], {
      timeout: FIRST_RUN_VERSION_PROBE_TIMEOUT_MS,
      encoding: 'utf8',
      env,
    });
    const reported = parseReportedVersion(stdout);
    if (reported === null) {
      return { ok: false, reason: 'version check returned no version string' };
    }
    if (reported !== expectedVersion) {
      return {
        ok: false,
        reason: `version check reported ${reported}, expected ${expectedVersion}`,
      };
    }
    return { ok: true };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `version check failed: ${message}` };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function isMuslLinux(): boolean {
  if (process.platform !== 'linux') return false;
  try {
    const report = process.report?.getReport?.() as
      | { header?: { glibcVersionRuntime?: string } }
      | undefined;
    return !report?.header?.glibcVersionRuntime;
  } catch {
    return false;
  }
}

function warnFsError(
  context: string,
  meta: Record<string, unknown>,
  err: unknown,
  ignoreMissing = true,
): void {
  const code = typeof err === 'object' && err !== null && 'code' in err ? err.code : undefined;
  if (ignoreMissing && code === 'ENOENT') return;
  console.warn(`[managed-runtime] ${context}`, {
    ...meta,
    err: err instanceof Error ? err.message : String(err),
  });
}
