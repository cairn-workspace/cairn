import { execFileSync } from 'node:child_process';
import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const KEY_FILENAME = '.vnc-key';
const CRED_FILENAME = 'vnc-credentials.enc.json';
const KEYCHAIN_SERVICE = 'cairn.desktop.vnc';
const KEYCHAIN_ACCOUNT = 'cairn-mac-vnc';
const CIPHER_ALGO = 'aes-256-gcm';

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
