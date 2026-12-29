import { randomBytes, scryptSync } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { OWNER_PASSWORD_MIN_CHARS } from '../tools/remote-access.js';
import { BRAND, ENV_VARS } from '../ui-tokens/brand.js';
import { timingSafeBytesEqual } from './timing-safe.js';

export const OWNER_PASSWORD_FILE_NAME = 'owner-password.json';

const KEY_BYTES = 64;
const SALT_BYTES = 16;
const SCRYPT_COST = 16_384;
const GENERATED_PASSWORD_BYTES = 12;

interface StoredPassword {
  salt: string;
  hash: string;
  cost: number;
}

export function ownerPasswordPath(homeDir: string): string {
  return join(homeDir, OWNER_PASSWORD_FILE_NAME);
}

function readStored(homeDir: string): StoredPassword | null {
  try {
    const raw = JSON.parse(
      readFileSync(ownerPasswordPath(homeDir), 'utf8'),
    ) as Partial<StoredPassword>;
    if (
      typeof raw.salt !== 'string' ||
      typeof raw.hash !== 'string' ||
      typeof raw.cost !== 'number'
    ) {
      return null;
    }
    return { salt: raw.salt, hash: raw.hash, cost: raw.cost };
  } catch {
    return null;
  }
}

export function hasOwnerPassword(homeDir: string): boolean {
  return existsSync(ownerPasswordPath(homeDir)) && readStored(homeDir) !== null;
}

export function writeOwnerPassword(homeDir: string, password: string): void {
  if (password.length < OWNER_PASSWORD_MIN_CHARS) {
    throw new Error(`password needs at least ${OWNER_PASSWORD_MIN_CHARS} characters`);
  }
  const salt = randomBytes(SALT_BYTES);
  const hash = scryptSync(password, salt, KEY_BYTES, { N: SCRYPT_COST });
  const path = ownerPasswordPath(homeDir);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const stored: StoredPassword = {
    salt: salt.toString('base64'),
    hash: hash.toString('base64'),
    cost: SCRYPT_COST,
  };
  writeFileSync(path, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
  chmodSync(path, 0o600);
}

export function verifyOwnerPassword(homeDir: string, password: string): boolean {
  const stored = readStored(homeDir);
  if (stored === null) return false;
  const expected = Buffer.from(stored.hash, 'base64');
  const actual = scryptSync(password, Buffer.from(stored.salt, 'base64'), expected.byteLength, {
    N: stored.cost,
  });
  return timingSafeBytesEqual(actual, expected);
}

export function generateOwnerPassword(): string {
  return randomBytes(GENERATED_PASSWORD_BYTES).toString('base64url');
}

export function runPasswordCommand(io: {
  env: NodeJS.ProcessEnv;
  writeOut(text: string): void;
  command?: string;
}): number {
  const home = resolve(io.env[ENV_VARS.home] ?? join(homedir(), BRAND.homeDirName));
  const password = generateOwnerPassword();
  writeOwnerPassword(home, password);
  io.writeOut(
    `New sign-in password: ${password}\nSign in to this server from any browser or device with it. It replaces the previous password (stored as a hash in ${ownerPasswordPath(home)}); you can change it later in Settings → Remote access.\n`,
  );
  return 0;
}
