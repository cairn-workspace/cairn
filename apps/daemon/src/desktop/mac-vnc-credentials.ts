import { spawn } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';
import {
  AES_256_GCM_ALGORITHM,
  AES_256_GCM_IV_BYTES,
  AES_256_GCM_KEY_BYTES,
  ENV_VARS,
} from '@cairn/shared';

const KEY_FILENAME = '.vnc-key';
const CRED_FILENAME = 'vnc-credentials.enc.json';
const KEYCHAIN_SERVICE = 'cairn.desktop.vnc';
const KEYCHAIN_ACCOUNT = 'cairn-mac-vnc';
const SECURITY_COMMAND_TIMEOUT_MS = 3_000;
const MAX_SECURITY_OUTPUT_BYTES = 1024 * 1024;
const KEYCHAIN_ITEM_NOT_FOUND_PATTERN = /could not be found in the keychain|errSecItemNotFound/i;

export const MAC_UNLOCK_KEYCHAIN_SERVICE = 'cairn.desktop.macos-unlock';
export const MAC_UNLOCK_KEYCHAIN_ACCOUNT = 'cairn-macos-unlock';
export const DEFAULT_MAC_UNLOCK_CACHE_TTL_MS = 60_000;

export class SecurityCommandError extends Error {
  readonly exitCode: number | null;
  readonly stderr: string;
  readonly timedOut: boolean;

  constructor(
    message: string,
    details: {
      readonly exitCode: number | null;
      readonly stderr: string;
      readonly timedOut: boolean;
    },
  ) {
    super(message);
    this.name = 'SecurityCommandError';
    this.exitCode = details.exitCode;
    this.stderr = details.stderr;
    this.timedOut = details.timedOut;
  }
}

export function isKeychainItemNotFoundError(error: unknown): boolean {
  if (error instanceof SecurityCommandError) {
    if (error.timedOut) return false;
    if (error.exitCode === 44) return true;
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(`${error.stderr}\n${error.message}`);
  }
  if (typeof error === 'object' && error !== null) {
    if ('timedOut' in error && error.timedOut === true) return false;
    if ('exitCode' in error && error.exitCode === 44) return true;
    if ('status' in error && error.status === 44) return true;
    if ('code' in error && error.code === 44) return true;
    const message = 'message' in error && typeof error.message === 'string' ? error.message : '';
    const stderr = 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(`${stderr}\n${message}`);
  }
  if (typeof error === 'string') {
    return KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(error);
  }
  return false;
}

export function runSecurityProcess(
  binary: string,
  args: readonly string[],
  stdin?: string,
  timeoutMs = SECURITY_COMMAND_TIMEOUT_MS,
): Promise<string> {
  const hasInput = stdin !== undefined;
  return new Promise<string>((resolvePromise, rejectPromise) => {
    let settled = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const child = spawn(binary, [...args], {
      stdio: [hasInput ? 'pipe' : 'ignore', 'pipe', 'pipe'],
    });
    const finishResolve = (output: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(output);
    };
    const finishReject = (err: SecurityCommandError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(err);
    };
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch (err) {
        console.warn('[mac-vnc-credentials] failed to kill timed-out security command', {
          binary,
          err: err instanceof Error ? err.message : String(err),
        });
      }
      finishReject(
        new SecurityCommandError(`${binary} timed out`, {
          exitCode: null,
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut: true,
        }),
      );
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      stdoutBytes += buf.length;
      if (stdoutBytes > MAX_SECURITY_OUTPUT_BYTES) {
        try {
          child.kill('SIGKILL');
        } catch (err) {
          console.warn('[mac-vnc-credentials] failed to kill oversized security command', {
            binary,
            err: err instanceof Error ? err.message : String(err),
          });
        }
        finishReject(
          new SecurityCommandError(`${binary} exceeded stdout limit`, {
            exitCode: null,
            stderr: Buffer.concat(stderrChunks).toString('utf8'),
            timedOut: false,
          }),
        );
        return;
      }
      stdoutChunks.push(buf);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes + buf.length <= MAX_SECURITY_OUTPUT_BYTES) {
        stderrChunks.push(buf);
        stderrBytes += buf.length;
      }
    });
    if (hasInput) {
      child.stdin?.on('error', () => {});
      child.stdin?.end(stdin, 'utf8');
    }
    child.once('error', (err) => {
      finishReject(
        new SecurityCommandError(err.message || `${binary} spawn failed`, {
          exitCode: null,
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut: false,
        }),
      );
    });
    child.once('close', (code, signal) => {
      const stdout = Buffer.concat(stdoutChunks).toString('utf8');
      const stderr = Buffer.concat(stderrChunks).toString('utf8');
      if (code === 0 && signal === null) {
        finishResolve(stdout);
      } else {
        finishReject(
          new SecurityCommandError(
            stderr.trim() ||
              `${binary} exited with code ${code ?? 'null'} signal ${signal ?? 'null'}`,
            {
              exitCode: code,
              stderr,
              timedOut: false,
            },
          ),
        );
      }
    });
  });
}

export interface LocalVncCredentialOptions {
  readonly cairnHome?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
  readonly useKeychain?: boolean;
}

export interface SaveLocalVncPasswordOptions extends LocalVncCredentialOptions {
  readonly password: string;
}

interface EncryptedEnvelope {
  readonly v: 1;
  readonly alg: typeof AES_256_GCM_ALGORITHM;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
  readonly updatedAt: number;
}

function resolveStoreDir(options: LocalVncCredentialOptions = {}): string {
  if (options.cairnHome !== undefined && options.cairnHome !== '') {
    return resolve(options.cairnHome);
  }
  const envHome = options.env?.[ENV_VARS.home];
  if (envHome !== undefined && envHome !== '') {
    return resolve(envHome);
  }
  const home = options.env?.HOME ?? homedir();
  return join(resolve(home), '.cairn-runner');
}

function shouldUseMacKeychain(dir: string, options: LocalVncCredentialOptions): boolean {
  if (options.useKeychain === false) return false;
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const tmp = resolve(tmpdir());
  return !dir.startsWith(tmp) && !dir.startsWith('/tmp/');
}

async function writeOwnerOnly(filePath: string, data: string | Buffer): Promise<void> {
  await writeFile(filePath, data, { mode: 0o600 });
  await chmod(filePath, 0o600);
}

function errorCodeOf(err: unknown): string | undefined {
  if (typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string') {
    return err.code;
  }
  return undefined;
}

async function readOrCreateKey(dir: string): Promise<Buffer> {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, KEY_FILENAME);
  try {
    const raw = (await readFile(keyPath, 'utf8')).trim();
    const key = Buffer.from(raw, 'base64');
    if (key.length === AES_256_GCM_KEY_BYTES) return key;
  } catch (err) {
    if (errorCodeOf(err) !== 'ENOENT') throw err;
  }
  const key = randomBytes(AES_256_GCM_KEY_BYTES);
  await writeOwnerOnly(keyPath, key.toString('base64'));
  return key;
}

async function tryKeychainSave(password: string): Promise<void> {
  try {
    await runSecurityProcess('security', [
      'add-generic-password',
      '-U',
      '-a',
      KEYCHAIN_ACCOUNT,
      '-s',
      KEYCHAIN_SERVICE,
      '-w',
      password,
    ]);
  } catch (err) {
    const code = errorCodeOf(err) ?? (err instanceof Error ? err.name : 'unknown');
    console.warn(`[mac-vnc-credentials] keychain save failed: ${code}`);
  }
}

async function tryKeychainLoad(): Promise<string | undefined> {
  try {
    const out = (
      await runSecurityProcess('security', [
        'find-generic-password',
        '-a',
        KEYCHAIN_ACCOUNT,
        '-s',
        KEYCHAIN_SERVICE,
        '-w',
      ])
    ).trim();
    return out === '' ? undefined : out;
  } catch {
    return undefined;
  }
}

async function tryKeychainDelete(): Promise<void> {
  try {
    await runSecurityProcess('security', [
      'delete-generic-password',
      '-a',
      KEYCHAIN_ACCOUNT,
      '-s',
      KEYCHAIN_SERVICE,
    ]);
  } catch (err) {
    if (err instanceof SecurityCommandError && KEYCHAIN_ITEM_NOT_FOUND_PATTERN.test(err.stderr)) {
      return;
    }
    const code = errorCodeOf(err) ?? (err instanceof Error ? err.name : 'unknown');
    console.warn(`[mac-vnc-credentials] keychain delete failed: ${code}`);
  }
}

export async function saveLocalVncPassword(
  options: SaveLocalVncPasswordOptions,
): Promise<{ storedAt: string }> {
  const password = options.password.trim();
  if (password === '') {
    throw new Error('VNC password must not be empty');
  }
  const dir = resolveStoreDir(options);
  const key = await readOrCreateKey(dir);
  const iv = randomBytes(AES_256_GCM_IV_BYTES);
  const cipher = createCipheriv(AES_256_GCM_ALGORITHM, key, iv);
  const ct = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: EncryptedEnvelope = {
    v: 1,
    alg: AES_256_GCM_ALGORITHM,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
    updatedAt: Date.now(),
  };
  const credPath = join(dir, CRED_FILENAME);
  await writeOwnerOnly(credPath, `${JSON.stringify(envelope, null, 2)}\n`);
  if (shouldUseMacKeychain(dir, options)) {
    await tryKeychainSave(password);
  }
  return { storedAt: credPath };
}

export async function loadLocalVncPassword(
  options: LocalVncCredentialOptions = {},
): Promise<string | undefined> {
  const candidateDirs: string[] = [];
  const primary = resolveStoreDir(options);
  candidateDirs.push(primary);
  const home = options.env?.HOME;
  if (home !== undefined && home !== '') {
    const fallback = join(resolve(home), '.cairn-runner');
    if (fallback !== primary) candidateDirs.push(fallback);
  }
  for (const dir of candidateDirs) {
    const credPath = join(dir, CRED_FILENAME);
    const keyPath = join(dir, KEY_FILENAME);
    try {
      const [keyRaw, credRaw] = await Promise.all([
        readFile(keyPath, 'utf8'),
        readFile(credPath, 'utf8'),
      ]);
      const key = Buffer.from(keyRaw.trim(), 'base64');
      if (key.length !== AES_256_GCM_KEY_BYTES) continue;
      const env = JSON.parse(credRaw) as Partial<EncryptedEnvelope>;
      if (env.v !== 1 || env.alg !== AES_256_GCM_ALGORITHM || !env.iv || !env.tag || !env.ct)
        continue;
      const decipher = createDecipheriv(AES_256_GCM_ALGORITHM, key, Buffer.from(env.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(env.ct, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      if (plain !== '') return plain;
    } catch (err) {
      if (errorCodeOf(err) !== 'ENOENT') {
        const code = errorCodeOf(err) ?? (err instanceof Error ? err.name : 'unknown');
        console.warn(`[mac-vnc-credentials] failed to load VNC credential from ${dir}: ${code}`);
      }
    }
  }
  if (shouldUseMacKeychain(primary, options)) {
    return await tryKeychainLoad();
  }
  return undefined;
}

export async function clearLocalVncPassword(
  options: LocalVncCredentialOptions = {},
): Promise<void> {
  const dir = resolveStoreDir(options);
  for (const name of [CRED_FILENAME, 'vnc-password']) {
    const target = join(dir, name);
    await rm(target, { force: true });
  }
  if (shouldUseMacKeychain(dir, options)) {
    await tryKeychainDelete();
  }
}

export async function hasLocalVncPassword(
  options: LocalVncCredentialOptions = {},
): Promise<boolean> {
  return (await loadLocalVncPassword(options)) !== undefined;
}

interface MacUnlockCacheEntry {
  readonly configured: boolean;
  readonly expiresAt: number;
  readonly generation: number;
}

interface MacUnlockKeyState {
  generation: number;
  mutationGeneration: number;
  activeMutations: number;
  entry: MacUnlockCacheEntry | undefined;
  inFlight: Promise<boolean> | undefined;
}

export interface MacUnlockPresenceCache {
  readonly defaultTtlMs: number;
  readonly now: () => number;
  readonly keys: Map<string, MacUnlockKeyState>;
  invalidate(options?: { readonly serviceName?: string; readonly accountName?: string }): void;
}

export function createMacUnlockPresenceCache(options?: {
  readonly ttlMs?: number;
  readonly now?: () => number;
}): MacUnlockPresenceCache {
  const cache: MacUnlockPresenceCache = {
    defaultTtlMs: options?.ttlMs ?? DEFAULT_MAC_UNLOCK_CACHE_TTL_MS,
    now: options?.now ?? Date.now,
    keys: new Map(),
    invalidate(invalidateOptions) {
      invalidateMacUnlockCache({ ...invalidateOptions, cache });
    },
  };
  return cache;
}

const defaultMacUnlockCache = createMacUnlockPresenceCache();

export interface MacUnlockCredentialOptions {
  readonly serviceName?: string;
  readonly accountName?: string;
  readonly platform?: NodeJS.Platform;
  readonly defaultUsername?: string;
  readonly runSecurity?: (args: readonly string[], stdin?: string) => Promise<string> | string;
  readonly cache?: MacUnlockPresenceCache;
  readonly cacheTtlMs?: number;
  readonly bypassCache?: boolean;
}

export interface SaveMacUnlockCredentialOptions extends MacUnlockCredentialOptions {
  readonly username?: string;
  readonly password: string;
}

export interface MacUnlockCredentials {
  readonly username: string;
  readonly password: string;
}

export interface MacUnlockStatus {
  readonly enabled: boolean;
  readonly username?: string;
}

function defaultRunSecurity(args: readonly string[], stdin?: string): Promise<string> {
  return runSecurityProcess('/usr/bin/security', args, stdin);
}

function quoteSecurityArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function resolveMacUnlockTarget(options: {
  readonly serviceName?: string;
  readonly accountName?: string;
}): {
  service: string;
  account: string;
} {
  return {
    service: options.serviceName ?? MAC_UNLOCK_KEYCHAIN_SERVICE,
    account: options.accountName ?? MAC_UNLOCK_KEYCHAIN_ACCOUNT,
  };
}

function macUnlockCacheKey(service: string, account: string): string {
  return `${service}\0${account}`;
}

function getMacUnlockKeyState(cache: MacUnlockPresenceCache, key: string): MacUnlockKeyState {
  let state = cache.keys.get(key);
  if (state === undefined) {
    state = {
      generation: 0,
      mutationGeneration: 0,
      activeMutations: 0,
      entry: undefined,
      inFlight: undefined,
    };
    cache.keys.set(key, state);
  }
  return state;
}

function invalidateMacUnlockCache(options?: {
  readonly serviceName?: string;
  readonly accountName?: string;
  readonly cache?: MacUnlockPresenceCache;
}): void {
  const cache = options?.cache ?? defaultMacUnlockCache;
  if (options?.serviceName === undefined && options?.accountName === undefined) {
    for (const state of cache.keys.values()) {
      state.generation += 1;
      state.mutationGeneration += 1;
      state.entry = undefined;
      state.inFlight = undefined;
    }
    return;
  }
  const { service, account } = resolveMacUnlockTarget(options);
  const state = getMacUnlockKeyState(cache, macUnlockCacheKey(service, account));
  state.generation += 1;
  state.mutationGeneration += 1;
  state.entry = undefined;
  state.inFlight = undefined;
}

function currentSystemUsername(): string {
  try {
    const name = userInfo().username.trim();
    if (name !== '') return name;
  } catch (err) {
    console.warn('[mac-vnc-credentials] failed to read system userInfo', {
      err: err instanceof Error ? err.message : String(err),
    });
  }
  return process.env.USER?.trim() || 'mac';
}

type MacUnlockProbeOutcome =
  | { readonly kind: 'found'; readonly credentials: MacUnlockCredentials }
  | { readonly kind: 'missing' }
  | { readonly kind: 'error' };

async function probeMacUnlockRaw(
  options: MacUnlockCredentialOptions,
): Promise<MacUnlockProbeOutcome> {
  const { service, account } = resolveMacUnlockTarget(options);
  const runSecurity = options.runSecurity ?? defaultRunSecurity;
  try {
    const raw = (
      await runSecurity(['find-generic-password', '-a', account, '-s', service, '-w'])
    ).trim();
    if (raw === '') return { kind: 'missing' };
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn('[cairn-daemon] mac-vnc-credentials: corrupted Keychain unlock credential JSON');
      return { kind: 'error' };
    }
    if (typeof parsed !== 'object' || parsed === null) return { kind: 'missing' };
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.username !== 'string' ||
      rec.username.trim() === '' ||
      typeof rec.password !== 'string' ||
      rec.password.length === 0
    ) {
      return { kind: 'missing' };
    }
    return {
      kind: 'found',
      credentials: { username: rec.username.trim(), password: rec.password },
    };
  } catch (error) {
    return isKeychainItemNotFoundError(error) ? { kind: 'missing' } : { kind: 'error' };
  }
}

export async function saveMacUnlockCredentials(options: SaveMacUnlockCredentialOptions): Promise<{
  readonly username: string;
  readonly service: string;
}> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    throw new Error('macOS Keychain auto-unlock is only supported on macOS');
  }
  if (options.password.length === 0) {
    throw new Error('macOS unlock password must not be empty');
  }
  const trimmedUser = options.username?.trim();
  const username =
    trimmedUser !== undefined && trimmedUser !== ''
      ? trimmedUser
      : options.defaultUsername?.trim() || currentSystemUsername();
  const { service, account } = resolveMacUnlockTarget(options);
  const cache = options.cache ?? defaultMacUnlockCache;
  const ttlMs = options.cacheTtlMs ?? cache.defaultTtlMs;
  const state = getMacUnlockKeyState(cache, macUnlockCacheKey(service, account));
  const runSecurity = options.runSecurity ?? defaultRunSecurity;
  const payload = JSON.stringify({ v: 1, username, password: options.password });
  const command = `add-generic-password -U -a ${quoteSecurityArg(account)} -s ${quoteSecurityArg(service)} -w ${quoteSecurityArg(payload)}\n`;

  state.generation += 1;
  state.mutationGeneration += 1;
  state.activeMutations += 1;
  const startMutationGen = state.mutationGeneration;
  state.entry = undefined;
  state.inFlight = undefined;
  try {
    await runSecurity(['-i'], command);
  } catch (error) {
    state.activeMutations = Math.max(0, state.activeMutations - 1);
    state.generation += 1;
    state.mutationGeneration += 1;
    state.entry = undefined;
    state.inFlight = undefined;
    throw error;
  }
  state.activeMutations = Math.max(0, state.activeMutations - 1);
  const uncontested = state.mutationGeneration === startMutationGen && state.activeMutations === 0;
  state.generation += 1;
  state.mutationGeneration += 1;
  state.inFlight = undefined;
  state.entry = uncontested
    ? {
        configured: true,
        expiresAt: cache.now() + ttlMs,
        generation: state.generation,
      }
    : undefined;
  return { username, service };
}

export async function loadMacUnlockCredentials(
  options: MacUnlockCredentialOptions = {},
): Promise<MacUnlockCredentials | undefined> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return undefined;
  const { service, account } = resolveMacUnlockTarget(options);
  const cache = options.cache ?? defaultMacUnlockCache;
  const ttlMs = options.cacheTtlMs ?? cache.defaultTtlMs;
  const state = getMacUnlockKeyState(cache, macUnlockCacheKey(service, account));
  const startGen = state.generation;
  const outcome = await probeMacUnlockRaw(options);
  if (outcome.kind === 'found') {
    if (state.generation === startGen && state.activeMutations === 0) {
      state.generation += 1;
      state.inFlight = undefined;
      state.entry = {
        configured: true,
        expiresAt: cache.now() + ttlMs,
        generation: state.generation,
      };
    }
    return outcome.credentials;
  }
  if (outcome.kind === 'missing') {
    if (state.generation === startGen && state.activeMutations === 0) {
      state.generation += 1;
      state.inFlight = undefined;
      state.entry = {
        configured: false,
        expiresAt: cache.now() + ttlMs,
        generation: state.generation,
      };
    }
    return undefined;
  }
  return undefined;
}

export async function clearMacUnlockCredentials(
  options: MacUnlockCredentialOptions = {},
): Promise<void> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return;
  const { service, account } = resolveMacUnlockTarget(options);
  const cache = options.cache ?? defaultMacUnlockCache;
  const ttlMs = options.cacheTtlMs ?? cache.defaultTtlMs;
  const state = getMacUnlockKeyState(cache, macUnlockCacheKey(service, account));
  const runSecurity = options.runSecurity ?? defaultRunSecurity;

  state.generation += 1;
  state.mutationGeneration += 1;
  state.activeMutations += 1;
  const startMutationGen = state.mutationGeneration;
  state.entry = undefined;
  state.inFlight = undefined;
  try {
    await runSecurity(['delete-generic-password', '-a', account, '-s', service]);
    state.activeMutations = Math.max(0, state.activeMutations - 1);
    const uncontested =
      state.mutationGeneration === startMutationGen && state.activeMutations === 0;
    state.generation += 1;
    state.mutationGeneration += 1;
    state.inFlight = undefined;
    state.entry = uncontested
      ? {
          configured: false,
          expiresAt: cache.now() + ttlMs,
          generation: state.generation,
        }
      : undefined;
  } catch (error) {
    state.activeMutations = Math.max(0, state.activeMutations - 1);
    const uncontested =
      state.mutationGeneration === startMutationGen && state.activeMutations === 0;
    state.generation += 1;
    state.mutationGeneration += 1;
    state.inFlight = undefined;
    state.entry =
      isKeychainItemNotFoundError(error) && uncontested
        ? {
            configured: false,
            expiresAt: cache.now() + ttlMs,
            generation: state.generation,
          }
        : undefined;
  }
}

export async function hasMacUnlockCredentials(
  options: MacUnlockCredentialOptions = {},
): Promise<boolean> {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return false;
  const { service, account } = resolveMacUnlockTarget(options);
  const cache = options.cache ?? defaultMacUnlockCache;
  const ttlMs = options.cacheTtlMs ?? cache.defaultTtlMs;
  const state = getMacUnlockKeyState(cache, macUnlockCacheKey(service, account));

  if (options.bypassCache === true) {
    state.generation += 1;
    state.inFlight = undefined;
  } else {
    if (state.entry !== undefined && cache.now() < state.entry.expiresAt) {
      return state.entry.configured;
    }
    if (state.inFlight !== undefined) {
      return state.inFlight;
    }
  }

  const startGen = state.generation;
  const readFreshEntry = (): boolean | undefined =>
    state.entry !== undefined &&
    state.entry.generation > startGen &&
    cache.now() < state.entry.expiresAt
      ? state.entry.configured
      : undefined;
  const probePromise = (async () => {
    const outcome = await probeMacUnlockRaw(options);
    if (outcome.kind === 'found') {
      if (state.generation === startGen && state.activeMutations === 0) {
        state.generation += 1;
        state.inFlight = undefined;
        state.entry = {
          configured: true,
          expiresAt: cache.now() + ttlMs,
          generation: state.generation,
        };
        return true;
      }
      return readFreshEntry() ?? true;
    }
    if (outcome.kind === 'missing') {
      if (state.generation === startGen && state.activeMutations === 0) {
        state.generation += 1;
        state.inFlight = undefined;
        state.entry = {
          configured: false,
          expiresAt: cache.now() + ttlMs,
          generation: state.generation,
        };
        return false;
      }
      return readFreshEntry() ?? false;
    }
    return state.generation === startGen ? false : (readFreshEntry() ?? false);
  })();

  const tracked = probePromise.finally(() => {
    if (state.inFlight === tracked) {
      state.inFlight = undefined;
    }
  });
  if (options.bypassCache !== true) {
    state.inFlight = tracked;
  }
  return tracked;
}

export async function getMacUnlockStatus(
  options: MacUnlockCredentialOptions = {},
): Promise<MacUnlockStatus> {
  const creds = await loadMacUnlockCredentials(options);
  return creds === undefined ? { enabled: false } : { enabled: true, username: creds.username };
}
