import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { z } from 'zod';
import {
  type AddressRefusalReason,
  abandonHostFile,
  addRemoteHost,
  advanceHostFile,
  type BootTarget,
  completeHostFile,
  createDefaultPersistedHosts,
  type HostFile,
  type HostStatus,
  type HostSwitchFailureReason,
  type HostSwitchProgressEvent,
  type HostSwitchStep,
  hostFileSchema,
  LOCAL_HOST_ID,
  normalizeEnvironmentId,
  normalizeRemoteOrigin,
  type RemoteHost,
  redactDeviceTokens,
  removeRemoteHost,
  resumeHostFile,
  sanitizePersistedHosts,
  statusFromPersistedHosts,
  switchSteps,
  validateDeviceToken,
} from '../../client-host/host-switch-schema.js';
import { chmodPosixSync, fchmodPosixSync } from '../posix-fs.js';
import { readValidatedJsonFile } from './host-switch-io.js';

export * from '../../client-host/host-switch-schema.js';

export interface DeviceTokenLookup {
  origin: string;
  environmentId?: string;
}

export interface DeviceTokenStore {
  readonly backend: 'keychain' | 'file' | 'memory';
  getToken(lookup: DeviceTokenLookup): Promise<string | null>;
  setToken(lookup: DeviceTokenLookup & { token: string }): Promise<void>;
  clearToken(lookup: DeviceTokenLookup): Promise<boolean>;
}

export interface KeychainCommandResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface KeychainCommandOptions {
  stdin?: string;
}

export interface KeychainCommandRunner {
  run(args: readonly string[], options?: KeychainCommandOptions): Promise<KeychainCommandResult>;
}

const DEFAULT_KEYCHAIN_SERVICE = 'com.cairn.desktop.device-token';

const tokenFilePayloadSchema = z.object({
  byOrigin: z.record(z.string(), z.string()).default({}),
  byEnvironmentId: z.record(z.string(), z.string()).default({}),
});

type TokenFilePayload = z.infer<typeof tokenFilePayloadSchema>;

function writeAtomicPrivateFile(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  const suffix = randomBytes(6).toString('hex');
  const tmpPath = `${filePath}.${process.pid}.${suffix}.tmp`;
  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, 'w', 0o600);
    fchmodPosixSync(fd, 0o600);
    writeSync(fd, content, 0, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, filePath);
    chmodPosixSync(filePath, 0o600);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch (closeErr) {
        console.warn('[host-switch] failed to close temp fd', String(closeErr));
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch (unlinkErr) {
      if ((unlinkErr as NodeJS.ErrnoException)?.code !== 'ENOENT')
        console.warn('[host-switch] failed to unlink temp file', String(unlinkErr));
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactDeviceTokens(`Failed to write ${filePath}: ${msg}`));
  }
}

function quoteSecurityArg(value: string): string {
  if (value.includes('\r') || value.includes('\n')) {
    throw new Error('Keychain argument must not contain newline characters.');
  }
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
  return `"${escaped}"`;
}

function redactTokenError(text: string, token: string): string {
  let out = redactDeviceTokens(text);
  if (token.length > 0) {
    const escaped = token.replaceAll('\\', '\\\\').replaceAll('"', '\\"');
    const variants = [escaped, token].filter(
      (value, index, list) => value.length > 0 && list.indexOf(value) === index,
    );
    variants.sort((a, b) => b.length - a.length);
    for (const variant of variants) {
      out = out.replaceAll(variant, '[REDACTED]');
    }
  }
  return out;
}

function defaultMacOsKeychainRunner(): KeychainCommandRunner {
  return {
    run(args: readonly string[], options?: KeychainCommandOptions): Promise<KeychainCommandResult> {
      return new Promise((resolve) => {
        const child = spawn('/usr/bin/security', [...args], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const finish = (code: number) => {
          if (settled) return;
          settled = true;
          resolve({ exitCode: code, stdout, stderr });
        };
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          stderr += chunk;
        });
        child.on('error', (error) => {
          stderr += error.message;
          finish(1);
        });
        child.on('close', (code) => {
          finish(code ?? 1);
        });
        if (options?.stdin !== undefined) {
          child.stdin.write(options.stdin);
        }
        child.stdin.end();
      });
    },
  };
}

function originKeyOrThrow(raw: string): string {
  const normalized = normalizeRemoteOrigin(raw);
  if (!normalized.ok) {
    throw new Error('Invalid host origin.');
  }
  return normalized.origin;
}

export function createMacOsKeychainTokenStore(options?: {
  service?: string;
  runner?: KeychainCommandRunner;
}): DeviceTokenStore {
  const service = options?.service ?? DEFAULT_KEYCHAIN_SERVICE;
  const runner = options?.runner ?? defaultMacOsKeychainRunner();

  async function findAccount(account: string): Promise<string | null> {
    const res = await runner.run(['find-generic-password', '-s', service, '-a', account, '-w']);
    if (res.exitCode === 0) {
      const value = res.stdout.trim();
      return value === '' ? null : value;
    }
    if (res.exitCode === 44) return null;
    throw new Error(
      redactDeviceTokens(`Keychain lookup failed (exit ${res.exitCode}): ${res.stderr.trim()}`),
    );
  }

  async function upsertAccount(account: string, token: string): Promise<void> {
    const command = `add-generic-password -U -s ${quoteSecurityArg(service)} -a ${quoteSecurityArg(account)} -w ${quoteSecurityArg(token)}\n`;
    const res = await runner.run(['-i'], { stdin: command });
    if (res.exitCode !== 0) {
      throw new Error(
        redactTokenError(
          `Keychain store failed (exit ${res.exitCode}): ${res.stderr.trim()}`,
          token,
        ),
      );
    }
  }

  async function deleteAccount(account: string): Promise<boolean> {
    const res = await runner.run(['delete-generic-password', '-s', service, '-a', account]);
    if (res.exitCode === 0) return true;
    if (res.exitCode === 44) return false;
    throw new Error(
      redactDeviceTokens(`Keychain delete failed (exit ${res.exitCode}): ${res.stderr.trim()}`),
    );
  }

  return {
    backend: 'keychain',
    async getToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        const byEnv = await findAccount(`env:${envId}`);
        if (byEnv !== null) return byEnv;
      }
      return findAccount(`origin:${origin}`);
    },
    async setToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      const validated = validateDeviceToken(lookup.token);
      if (!validated.ok) throw new Error(validated.error);
      await upsertAccount(`origin:${origin}`, validated.token);
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        await upsertAccount(`env:${envId}`, validated.token);
      }
    },
    async clearToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      let removed = await deleteAccount(`origin:${origin}`);
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        const removedEnv = await deleteAccount(`env:${envId}`);
        removed = removed || removedEnv;
      }
      return removed;
    },
  };
}

function readTokenFile(filePath: string): TokenFilePayload {
  return readValidatedJsonFile(filePath, tokenFilePayloadSchema, 'device token store', {
    byOrigin: {},
    byEnvironmentId: {},
  });
}

export function createAtomicFileTokenStore(filePath: string): DeviceTokenStore {
  return {
    backend: 'file',
    async getToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      const data = readTokenFile(filePath);
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        const envToken = data.byEnvironmentId[envId];
        if (envToken !== undefined) return envToken;
      }
      return data.byOrigin[origin] ?? null;
    },
    async setToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      const validated = validateDeviceToken(lookup.token);
      if (!validated.ok) throw new Error(validated.error);
      const data = readTokenFile(filePath);
      data.byOrigin[origin] = validated.token;
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        data.byEnvironmentId[envId] = validated.token;
      }
      writeAtomicPrivateFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
    },
    async clearToken(lookup) {
      const origin = originKeyOrThrow(lookup.origin);
      const data = readTokenFile(filePath);
      let removed = false;
      const clearedValues = new Set<string>();
      const existingOrigin = data.byOrigin[origin];
      if (existingOrigin !== undefined) {
        clearedValues.add(existingOrigin);
        delete data.byOrigin[origin];
        removed = true;
      }
      const envId = normalizeEnvironmentId(lookup.environmentId);
      if (envId !== undefined) {
        const existingEnv = data.byEnvironmentId[envId];
        if (existingEnv !== undefined) {
          clearedValues.add(existingEnv);
          delete data.byEnvironmentId[envId];
          removed = true;
        }
      }
      if (clearedValues.size > 0) {
        for (const [k, v] of Object.entries(data.byOrigin)) {
          if (clearedValues.has(v)) {
            delete data.byOrigin[k];
            removed = true;
          }
        }
      }
      if (removed) {
        writeAtomicPrivateFile(filePath, `${JSON.stringify(data, null, 2)}\n`);
      }
      return removed;
    },
  };
}

export function createDefaultDeviceTokenStore(options: {
  filePath: string;
  platform?: NodeJS.Platform;
  keychainRunner?: KeychainCommandRunner;
  keychainService?: string;
}): DeviceTokenStore {
  const platform = options.platform ?? process.platform;
  if (platform === 'darwin') {
    return createMacOsKeychainTokenStore({
      ...(options.keychainService !== undefined ? { service: options.keychainService } : {}),
      ...(options.keychainRunner !== undefined ? { runner: options.keychainRunner } : {}),
    });
  }
  return createAtomicFileTokenStore(options.filePath);
}

export function loadHostFile(filePath: string): HostFile {
  const file = readValidatedJsonFile(filePath, hostFileSchema, 'host registry', {
    hosts: createDefaultPersistedHosts(),
  });
  const sanitized = sanitizePersistedHosts(file.hosts);
  const knowsTarget = (id: string) =>
    id === LOCAL_HOST_ID || sanitized.hosts.remotes.some((r) => r.id === id);
  const journal =
    file.switch !== undefined && knowsTarget(file.switch.toId) ? file.switch : undefined;
  return journal !== undefined
    ? { hosts: sanitized.hosts, switch: journal }
    : { hosts: sanitized.hosts };
}

export function saveHostFileAtomic(filePath: string, file: HostFile): void {
  writeAtomicPrivateFile(filePath, `${JSON.stringify(file, null, 2)}\n`);
}

class HostSwitchTurns {
  private queue: Promise<void> = Promise.resolve();
  private goingTo: string | null = null;

  async runSwitch<T>(
    targetId: string,
    fn: () => Promise<T>,
  ): Promise<{ joined: true } | { joined: false; value: T }> {
    if (this.goingTo === targetId) {
      return { joined: true };
    }
    this.goingTo = targetId;
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      const value = await fn();
      return { joined: false, value };
    } finally {
      if (this.goingTo === targetId) {
        this.goingTo = null;
      }
      release();
    }
  }

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

export type RemoteProbeOutcome =
  | { ok: true; environmentId?: string }
  | { ok: false; kind: 'unreachable'; detail?: string }
  | { ok: false; kind: 'http_error'; status: number };

export type RemoteAuthOutcome = { ok: true } | { ok: false; status?: number; detail?: string };

export type HostSwitchResult =
  | { ok: true; joined: boolean; status: HostStatus }
  | { ok: false; rolledBack: boolean; reason: HostSwitchFailureReason; status: HostStatus };

export interface HostSwitchControllerOptions {
  hostFilePath: string;
  tokenStore: DeviceTokenStore;
  probeRemote: (origin: string) => Promise<RemoteProbeOutcome>;
  authenticateRemote?: (input: {
    origin: string;
    token: string | null;
    environmentId?: string;
  }) => Promise<RemoteAuthOutcome>;
  stopCurrentHost: () => Promise<void>;
  startLocalHost: () => Promise<{ origin: string }>;
  openHost: (target: BootTarget) => Promise<void>;
  onProgress?: (event: HostSwitchProgressEvent) => void;
  nowMs?: () => number;
}

export interface HostSwitchController {
  getStatus(): HostStatus;
  getCurrentTransition(): HostSwitchProgressEvent | null;
  addRemote(input: {
    url: string;
    label?: string;
  }): Promise<
    { ok: true; host: RemoteHost; status: HostStatus } | { ok: false; reason: AddressRefusalReason }
  >;
  removeRemote(
    id: string,
  ): Promise<{ ok: true; wasActive: boolean; status: HostStatus } | { ok: false; error: string }>;
  saveDeviceToken(input: { origin: string; token: string; environmentId?: string }): Promise<void>;
  getDeviceToken(lookup: DeviceTokenLookup): Promise<string | null>;
  clearDeviceToken(lookup: DeviceTokenLookup): Promise<boolean>;
  switchTo(targetId: string, options?: { pressedAtMs?: number }): Promise<HostSwitchResult>;
  resumePendingSwitch(): HostFile;
}

function redactFailure(reason: HostSwitchFailureReason): HostSwitchFailureReason {
  if ('detail' in reason && reason.detail !== undefined) {
    return { ...reason, detail: redactDeviceTokens(reason.detail) };
  }
  return reason;
}

function errorMessage(err: unknown): string {
  return redactDeviceTokens(err instanceof Error ? err.message : String(err));
}

export function createHostSwitchController(
  options: HostSwitchControllerOptions,
): HostSwitchController {
  const turns = new HostSwitchTurns();
  const now = options.nowMs ?? (() => Date.now());
  let currentTransition: HostSwitchProgressEvent | null = null;

  function emitProgress(event: HostSwitchProgressEvent): void {
    currentTransition =
      event.phase === 'completed' || event.phase === 'rolled_back' || event.phase === 'failed'
        ? null
        : event;
    options.onProgress?.(event);
  }

  function displayNameOf(file: HostFile, id: string): string {
    const remote = file.hosts.remotes.find((r) => r.id === id);
    if (remote === undefined) return 'Local';
    return remote.name.trim() !== '' ? remote.name.trim() : remote.url;
  }

  return {
    getStatus() {
      const file = loadHostFile(options.hostFilePath);
      return statusFromPersistedHosts(file.hosts);
    },

    getCurrentTransition() {
      return currentTransition;
    },

    async addRemote(input) {
      return turns.runExclusive(async () => {
        const file = loadHostFile(options.hostFilePath);
        const added = addRemoteHost(file.hosts, input);
        if (!added.ok) return added;
        const nextFile: HostFile =
          file.switch !== undefined
            ? { hosts: added.hosts, switch: file.switch }
            : { hosts: added.hosts };
        saveHostFileAtomic(options.hostFilePath, nextFile);
        return {
          ok: true,
          host: added.host,
          status: statusFromPersistedHosts(added.hosts),
        };
      });
    },

    async removeRemote(id) {
      return turns.runExclusive(async () => {
        const file = loadHostFile(options.hostFilePath);
        const removed = removeRemoteHost(file.hosts, id);
        if (!removed.ok) return removed;
        const nextFile: HostFile =
          file.switch !== undefined && file.switch.toId !== id
            ? { hosts: removed.hosts, switch: file.switch }
            : { hosts: removed.hosts };
        saveHostFileAtomic(options.hostFilePath, nextFile);
        for (const origin of removed.removedOrigins) {
          await options.tokenStore.clearToken({ origin });
        }
        for (const envId of removed.orphanedEnvIds) {
          const fallbackOrigin = removed.removedOrigins[0];
          if (fallbackOrigin !== undefined) {
            await options.tokenStore.clearToken({ origin: fallbackOrigin, environmentId: envId });
          }
        }
        return {
          ok: true,
          wasActive: removed.wasActive,
          status: statusFromPersistedHosts(removed.hosts),
        };
      });
    },

    async saveDeviceToken(input) {
      await turns.runExclusive(async () => {
        const origin = originKeyOrThrow(input.origin);
        const envId = normalizeEnvironmentId(input.environmentId);
        await options.tokenStore.setToken({
          origin,
          token: input.token,
          ...(envId !== undefined ? { environmentId: envId } : {}),
        });
        if (envId !== undefined) {
          const file = loadHostFile(options.hostFilePath);
          let changed = false;
          for (const remote of file.hosts.remotes) {
            const norm = normalizeRemoteOrigin(remote.url);
            if (norm.ok && norm.origin === origin && remote.environmentId !== envId) {
              remote.environmentId = envId;
              changed = true;
            }
          }
          if (changed) saveHostFileAtomic(options.hostFilePath, file);
        }
      });
    },

    async getDeviceToken(lookup) {
      return options.tokenStore.getToken(lookup);
    },

    async clearDeviceToken(lookup) {
      return turns.runExclusive(async () => options.tokenStore.clearToken(lookup));
    },

    async switchTo(targetId, switchOptions) {
      const turn = await turns.runSwitch(targetId, async (): Promise<HostSwitchResult> => {
        let file = loadHostFile(options.hostFilePath);
        const fromId = file.hosts.activeId;
        const toLocal = targetId === LOCAL_HOST_ID;
        const remote = toLocal ? undefined : file.hosts.remotes.find((r) => r.id === targetId);
        if (!toLocal && remote === undefined) {
          return {
            ok: false,
            rolledBack: false,
            reason: { kind: 'unknown_host', id: targetId },
            status: statusFromPersistedHosts(file.hosts),
          };
        }

        const steps = switchSteps(toLocal);
        const startedAtMs = switchOptions?.pressedAtMs ?? now();
        const hostName = displayNameOf(file, targetId);
        const initialOrigin =
          remote !== undefined
            ? (() => {
                const n = normalizeRemoteOrigin(remote.url);
                return n.ok ? n.origin : null;
              })()
            : null;
        let activeOrigin: string | null = initialOrigin;

        const makeEvent = (
          currentStep: HostSwitchStep,
          phase: HostSwitchProgressEvent['phase'],
          failure?: HostSwitchFailureReason,
        ): HostSwitchProgressEvent => ({
          switching: phase === 'started' || phase === 'step',
          fromId,
          toId: targetId,
          hostName,
          hostOrigin: activeOrigin,
          steps,
          currentIndex: Math.max(0, steps.indexOf(currentStep)),
          currentStep,
          startedAtMs,
          stepStartedAtMs: now(),
          phase,
          ...(failure !== undefined ? { failure } : {}),
        });

        const persistAdvance = (step: HostSwitchStep): void => {
          file = advanceHostFile(file, { toId: targetId, fromId, step, startedAtMs });
          saveHostFileAtomic(options.hostFilePath, file);
        };

        const failSwitch = (
          step: HostSwitchStep,
          rawReason: HostSwitchFailureReason,
        ): HostSwitchResult => {
          const reason = redactFailure(rawReason);
          const abandoned = abandonHostFile(file, fromId);
          file = abandoned.file;
          saveHostFileAtomic(options.hostFilePath, file);
          emitProgress(makeEvent(step, abandoned.rolledBack ? 'rolled_back' : 'failed', reason));
          return {
            ok: false,
            rolledBack: abandoned.rolledBack,
            reason,
            status: statusFromPersistedHosts(file.hosts),
          };
        };

        if (!toLocal && remote !== undefined) {
          persistAdvance('probe');
          emitProgress(makeEvent('probe', 'started'));

          const norm = normalizeRemoteOrigin(remote.url);
          if (!norm.ok) {
            return failSwitch('probe', { kind: 'invalid_address', reason: norm.reason });
          }
          const origin = norm.origin;
          activeOrigin = origin;

          let probe: RemoteProbeOutcome;
          try {
            probe = await options.probeRemote(origin);
          } catch (err) {
            return failSwitch('probe', { kind: 'unreachable', origin, detail: errorMessage(err) });
          }

          if (!probe.ok) {
            if (probe.kind === 'unreachable') {
              return failSwitch('probe', {
                kind: 'unreachable',
                origin,
                ...(probe.detail !== undefined ? { detail: probe.detail } : {}),
              });
            }
            return failSwitch('probe', { kind: 'http_error', origin, status: probe.status });
          }

          const envId = normalizeEnvironmentId(probe.environmentId ?? remote.environmentId);
          if (envId !== undefined && remote.environmentId !== envId) {
            remote.environmentId = envId;
          }

          if (options.authenticateRemote !== undefined) {
            let token: string | null;
            try {
              token = await options.tokenStore.getToken({
                origin,
                ...(envId !== undefined ? { environmentId: envId } : {}),
              });
            } catch (err) {
              return failSwitch('probe', {
                kind: 'auth_rejected',
                origin,
                detail: errorMessage(err),
              });
            }

            let auth: RemoteAuthOutcome;
            try {
              auth = await options.authenticateRemote({
                origin,
                token,
                ...(envId !== undefined ? { environmentId: envId } : {}),
              });
            } catch (err) {
              return failSwitch('probe', {
                kind: 'auth_rejected',
                origin,
                detail: errorMessage(err),
              });
            }

            if (!auth.ok) {
              return failSwitch('probe', {
                kind: 'auth_rejected',
                origin,
                ...(auth.status !== undefined ? { status: auth.status } : {}),
                ...(auth.detail !== undefined ? { detail: auth.detail } : {}),
              });
            }
          }

          persistAdvance('save');
          emitProgress(makeEvent('save', 'step'));

          persistAdvance('stop');
          emitProgress(makeEvent('stop', 'step'));
          try {
            await options.stopCurrentHost();
          } catch (err) {
            return failSwitch('stop', { kind: 'open_failed', origin, detail: errorMessage(err) });
          }

          persistAdvance('open');
          emitProgress(makeEvent('open', 'step'));
          try {
            await options.openHost({ kind: 'remote', id: remote.id, url: remote.url, origin });
          } catch (err) {
            return failSwitch('open', { kind: 'open_failed', origin, detail: errorMessage(err) });
          }

          file = completeHostFile(file);
          saveHostFileAtomic(options.hostFilePath, file);
          emitProgress(makeEvent('open', 'completed'));
          return { ok: true, joined: false, status: statusFromPersistedHosts(file.hosts) };
        }

        persistAdvance('save');
        emitProgress(makeEvent('save', 'started'));

        persistAdvance('stop');
        emitProgress(makeEvent('stop', 'step'));
        try {
          await options.stopCurrentHost();
        } catch (err) {
          return failSwitch('stop', { kind: 'local_start_failed', detail: errorMessage(err) });
        }

        persistAdvance('start');
        emitProgress(makeEvent('start', 'step'));
        let started: { origin: string };
        try {
          started = await options.startLocalHost();
          activeOrigin = started.origin;
        } catch (err) {
          return failSwitch('start', { kind: 'local_start_failed', detail: errorMessage(err) });
        }

        persistAdvance('open');
        emitProgress(makeEvent('open', 'step'));
        try {
          await options.openHost({ kind: 'local' });
        } catch (err) {
          return failSwitch('open', {
            kind: 'open_failed',
            origin: started.origin,
            detail: errorMessage(err),
          });
        }

        file = completeHostFile(file);
        saveHostFileAtomic(options.hostFilePath, file);
        emitProgress(makeEvent('open', 'completed'));
        return { ok: true, joined: false, status: statusFromPersistedHosts(file.hosts) };
      });

      if (turn.joined) {
        return {
          ok: true,
          joined: true,
          status: statusFromPersistedHosts(loadHostFile(options.hostFilePath).hosts),
        };
      }
      return turn.value;
    },

    resumePendingSwitch() {
      const file = loadHostFile(options.hostFilePath);
      const resumed = resumeHostFile(file);
      if (resumed !== file) {
        saveHostFileAtomic(options.hostFilePath, resumed);
      }
      return resumed;
    },
  };
}
