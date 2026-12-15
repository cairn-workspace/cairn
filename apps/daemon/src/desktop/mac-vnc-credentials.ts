import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join, resolve } from 'node:path';

const KEY_FILENAME = '.vnc-key';
const CRED_FILENAME = 'vnc-credentials.enc.json';
const KEYCHAIN_SERVICE = 'cairn.desktop.vnc';
const KEYCHAIN_ACCOUNT = 'cairn-mac-vnc';
const CIPHER_ALGO = 'aes-256-gcm';

export const MAC_UNLOCK_KEYCHAIN_SERVICE = 'cairn.desktop.macos-unlock';
export const MAC_UNLOCK_KEYCHAIN_ACCOUNT = 'cairn-macos-unlock';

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
  readonly alg: typeof CIPHER_ALGO;
  readonly iv: string;
  readonly tag: string;
  readonly ct: string;
  readonly updatedAt: number;
}

function resolveStoreDir(options: LocalVncCredentialOptions = {}): string {
  if (options.cairnHome !== undefined && options.cairnHome !== '') {
    return resolve(options.cairnHome);
  }
  const envHome = options.env?.CAIRN_HOME;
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

function writeOwnerOnly(filePath: string, data: string | Buffer): void {
  writeFileSync(filePath, data, { mode: 0o600 });
  chmodSync(filePath, 0o600);
}

function readOrCreateKey(dir: string): Buffer {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const keyPath = join(dir, KEY_FILENAME);
  if (existsSync(keyPath)) {
    const raw = readFileSync(keyPath, 'utf8').trim();
    const key = Buffer.from(raw, 'base64');
    if (key.length === 32) return key;
  }
  const key = randomBytes(32);
  writeOwnerOnly(keyPath, key.toString('base64'));
  return key;
}

function tryKeychainSave(password: string): void {
  try {
    execFileSync(
      'security',
      [
        'add-generic-password',
        '-U',
        '-a',
        KEYCHAIN_ACCOUNT,
        '-s',
        KEYCHAIN_SERVICE,
        '-w',
        password,
      ],
      { stdio: 'ignore', timeout: 3_000 },
    );
  } catch {}
}

function tryKeychainLoad(): string | undefined {
  try {
    const out = execFileSync(
      'security',
      ['find-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE, '-w'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 3_000 },
    ).trim();
    return out === '' ? undefined : out;
  } catch {
    return undefined;
  }
}

function tryKeychainDelete(): void {
  try {
    execFileSync(
      'security',
      ['delete-generic-password', '-a', KEYCHAIN_ACCOUNT, '-s', KEYCHAIN_SERVICE],
      { stdio: 'ignore', timeout: 3_000 },
    );
  } catch {}
}

export function saveLocalVncPassword(options: SaveLocalVncPasswordOptions): { storedAt: string } {
  const password = options.password.trim();
  if (password === '') {
    throw new Error('VNC password must not be empty');
  }
  const dir = resolveStoreDir(options);
  const key = readOrCreateKey(dir);
  const iv = randomBytes(12);
  const cipher = createCipheriv(CIPHER_ALGO, key, iv);
  const ct = Buffer.concat([cipher.update(password, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const envelope: EncryptedEnvelope = {
    v: 1,
    alg: CIPHER_ALGO,
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    ct: ct.toString('base64'),
    updatedAt: Date.now(),
  };
  const credPath = join(dir, CRED_FILENAME);
  writeOwnerOnly(credPath, `${JSON.stringify(envelope, null, 2)}\n`);
  if (shouldUseMacKeychain(dir, options)) {
    tryKeychainSave(password);
  }
  return { storedAt: credPath };
}

export function loadLocalVncPassword(options: LocalVncCredentialOptions = {}): string | undefined {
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
    if (!existsSync(credPath) || !existsSync(keyPath)) continue;
    try {
      const key = Buffer.from(readFileSync(keyPath, 'utf8').trim(), 'base64');
      if (key.length !== 32) continue;
      const env = JSON.parse(readFileSync(credPath, 'utf8')) as Partial<EncryptedEnvelope>;
      if (env.v !== 1 || env.alg !== CIPHER_ALGO || !env.iv || !env.tag || !env.ct) continue;
      const decipher = createDecipheriv(CIPHER_ALGO, key, Buffer.from(env.iv, 'base64'));
      decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
      const plain = Buffer.concat([
        decipher.update(Buffer.from(env.ct, 'base64')),
        decipher.final(),
      ]).toString('utf8');
      if (plain !== '') return plain;
    } catch {}
  }
  if (shouldUseMacKeychain(primary, options)) {
    return tryKeychainLoad();
  }
  return undefined;
}

export function clearLocalVncPassword(options: LocalVncCredentialOptions = {}): void {
  const dir = resolveStoreDir(options);
  for (const name of [CRED_FILENAME, 'vnc-password']) {
    const target = join(dir, name);
    if (existsSync(target)) {
      rmSync(target, { force: true });
    }
  }
  if (shouldUseMacKeychain(dir, options)) {
    tryKeychainDelete();
  }
}

export function hasLocalVncPassword(options: LocalVncCredentialOptions = {}): boolean {
  return loadLocalVncPassword(options) !== undefined;
}

export interface MacUnlockCredentialOptions {
  readonly serviceName?: string;
  readonly accountName?: string;
  readonly platform?: NodeJS.Platform;
  readonly defaultUsername?: string;
  readonly runSecurity?: (args: readonly string[], stdin?: string) => string;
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

function defaultRunSecurity(args: readonly string[], stdin?: string): string {
  return execFileSync('/usr/bin/security', [...args], {
    encoding: 'utf8',
    timeout: 3_000,
    ...(stdin !== undefined
      ? { input: stdin, stdio: ['pipe', 'pipe', 'pipe'] }
      : { stdio: ['ignore', 'pipe', 'pipe'] }),
  });
}

function quoteSecurityArg(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function resolveMacUnlockTarget(options: MacUnlockCredentialOptions): {
  service: string;
  account: string;
} {
  return {
    service: options.serviceName ?? MAC_UNLOCK_KEYCHAIN_SERVICE,
    account: options.accountName ?? MAC_UNLOCK_KEYCHAIN_ACCOUNT,
  };
}

function currentSystemUsername(): string {
  try {
    const name = userInfo().username.trim();
    if (name !== '') return name;
  } catch {}
  return process.env.USER?.trim() || 'mac';
}

export function saveMacUnlockCredentials(options: SaveMacUnlockCredentialOptions): {
  readonly username: string;
  readonly service: string;
} {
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
  const runSecurity = options.runSecurity ?? defaultRunSecurity;
  const payload = JSON.stringify({ v: 1, username, password: options.password });
  const command = `add-generic-password -U -a ${quoteSecurityArg(account)} -s ${quoteSecurityArg(service)} -w ${quoteSecurityArg(payload)}\n`;
  runSecurity(['-i'], command);
  return { username, service };
}

export function loadMacUnlockCredentials(
  options: MacUnlockCredentialOptions = {},
): MacUnlockCredentials | undefined {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return undefined;
  const { service, account } = resolveMacUnlockTarget(options);
  const runSecurity = options.runSecurity ?? defaultRunSecurity;
  try {
    const raw = runSecurity(['find-generic-password', '-a', account, '-s', service, '-w']).trim();
    if (raw === '') return undefined;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const rec = parsed as Record<string, unknown>;
    if (
      typeof rec.username !== 'string' ||
      rec.username.trim() === '' ||
      typeof rec.password !== 'string' ||
      rec.password.length === 0
    ) {
      return undefined;
    }
    return { username: rec.username.trim(), password: rec.password };
  } catch {
    return undefined;
  }
}

export function clearMacUnlockCredentials(options: MacUnlockCredentialOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') return;
  const { service, account } = resolveMacUnlockTarget(options);
  const runSecurity = options.runSecurity ?? defaultRunSecurity;
  try {
    runSecurity(['delete-generic-password', '-a', account, '-s', service]);
  } catch {}
}

export function hasMacUnlockCredentials(options: MacUnlockCredentialOptions = {}): boolean {
  return loadMacUnlockCredentials(options) !== undefined;
}

export function getMacUnlockStatus(options: MacUnlockCredentialOptions = {}): MacUnlockStatus {
  const creds = loadMacUnlockCredentials(options);
  if (creds === undefined) return { enabled: false };
  return { enabled: true, username: creds.username };
}
