import { createHmac, createPublicKey, randomBytes, timingSafeEqual, verify } from 'node:crypto';
import {
  MACHINE_ACCESS_TOKEN_PREFIX,
  MACHINE_CREDENTIAL_SIGNATURE_PURPOSE,
  MACHINE_DEVICE_KEY_PATTERN,
  MACHINE_ENROLL_CHALLENGE_SUBJECT,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { machine } from '../../db/schema.js';
import { hashCredential } from '../../lib/hash.js';
import type { KeySecretBox } from '../../lib/secret-box.js';

export const MACHINE_ACCESS_TOKEN_TTL_MS = 10 * 60 * 1000;
export const MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS = 5 * 60 * 1000;
export const MACHINE_CHALLENGE_TTL_MS = 60 * 1000;

type MachineRow = typeof machine.$inferSelect;

const macKeys = new WeakMap<KeySecretBox, Buffer>();
const usedChallenges = new WeakMap<KeySecretBox, Map<string, number>>();

function macKey(box: KeySecretBox): Buffer {
  const cached = macKeys.get(box);
  if (cached) return cached;
  const key = createHmac('sha256', box.keyBytes).update('machine-credential-v1').digest();
  macKeys.set(box, key);
  return key;
}

function mac(box: KeySecretBox, ...parts: string[]): Buffer {
  return createHmac('sha256', macKey(box)).update(parts.join('\n')).digest();
}

function sameMac(expected: Buffer, provided: string): boolean {
  const given = Buffer.from(provided, 'base64url');
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export function isMachineAccessToken(token: string): boolean {
  return token.startsWith(MACHINE_ACCESS_TOKEN_PREFIX);
}

export function mintMachineAccessToken(
  box: KeySecretBox,
  row: Pick<MachineRow, 'id' | 'devicePublicKey' | 'tokenHash'>,
  now = Date.now(),
): { token: string; expiresInMs: number } {
  const expiry = String(now + MACHINE_ACCESS_TOKEN_TTL_MS);
  const signature = mac(
    box,
    'access',
    row.id,
    expiry,
    row.devicePublicKey ?? '',
    row.tokenHash ?? '',
  ).toString('base64url');
  return {
    token: `${MACHINE_ACCESS_TOKEN_PREFIX}${row.id}.${expiry}.${signature}`,
    expiresInMs: MACHINE_ACCESS_TOKEN_TTL_MS,
  };
}

export function findMachineByBearer(
  db: Db,
  box: KeySecretBox,
  token: string,
  opts: { allowExpired?: boolean; now?: number } = {},
): MachineRow | undefined {
  if (!isMachineAccessToken(token)) {
    return db
      .select()
      .from(machine)
      .where(and(eq(machine.tokenHash, hashCredential(token)), isNull(machine.devicePublicKey)))
      .get();
  }
  const [machineId, expiry, signature, ...rest] = token
    .slice(MACHINE_ACCESS_TOKEN_PREFIX.length)
    .split('.');
  if (machineId === undefined || expiry === undefined || signature === undefined) return undefined;
  if (rest.length > 0 || !/^\d{1,16}$/.test(expiry)) return undefined;
  const row = db.select().from(machine).where(eq(machine.id, machineId)).get();
  if (row === undefined || row.retiredAt !== null || row.devicePublicKey === null) return undefined;
  if (row.tokenHash === null) return undefined;
  const expected = mac(box, 'access', row.id, expiry, row.devicePublicKey, row.tokenHash);
  if (!sameMac(expected, signature)) return undefined;
  if (
    opts.allowExpired !== true &&
    Number(expiry) + MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS <= (opts.now ?? Date.now())
  ) {
    return undefined;
  }
  return row;
}

export function newMachineChallenge(
  box: KeySecretBox,
  machineId: string,
  now = Date.now(),
): string {
  const expiry = String(now + MACHINE_CHALLENGE_TTL_MS);
  const nonce = randomBytes(16).toString('base64url');
  return `${expiry}.${nonce}.${mac(box, 'challenge', machineId, expiry, nonce).toString('base64url')}`;
}

function challengeIsFresh(
  box: KeySecretBox,
  machineId: string,
  challenge: string,
  now: number,
): boolean {
  const [expiry, nonce, signature, ...rest] = challenge.split('.');
  if (expiry === undefined || nonce === undefined || signature === undefined || rest.length > 0) {
    return false;
  }
  if (!/^\d{1,16}$/.test(expiry) || Number(expiry) <= now) return false;
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(nonce)) return false;
  return sameMac(mac(box, 'challenge', machineId, expiry, nonce), signature);
}

function consumeChallenge(box: KeySecretBox, challenge: string, now: number): boolean {
  let used = usedChallenges.get(box);
  if (used === undefined) {
    used = new Map();
    usedChallenges.set(box, used);
  }
  for (const [seen, expiry] of used) if (expiry <= now) used.delete(seen);
  if (used.has(challenge)) return false;
  used.set(challenge, now + MACHINE_CHALLENGE_TTL_MS);
  return true;
}

export function isDevicePublicKey(value: string): boolean {
  if (!MACHINE_DEVICE_KEY_PATTERN.test(value)) return false;
  try {
    return (
      createPublicKey({ key: Buffer.from(value, 'base64url'), format: 'der', type: 'spki' })
        .asymmetricKeyType === 'ed25519'
    );
  } catch {
    return false;
  }
}

export function redeemMachineChallenge(
  box: KeySecretBox,
  row: Pick<MachineRow, 'id' | 'devicePublicKey'>,
  challenge: string,
  signature: string,
  now = Date.now(),
): boolean {
  if (row.devicePublicKey === null || !challengeIsFresh(box, row.id, challenge, now)) return false;
  let valid = false;
  try {
    valid = verify(
      null,
      Buffer.from(`${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\n${row.id}\n${challenge}`, 'utf8'),
      createPublicKey({
        key: Buffer.from(row.devicePublicKey, 'base64url'),
        format: 'der',
        type: 'spki',
      }),
      Buffer.from(signature, 'base64url'),
    );
  } catch {
    return false;
  }
  return valid && consumeChallenge(box, challenge, now);
}

export function provenDeviceKey(
  box: KeySecretBox,
  proof: { devicePublicKey?: string; deviceChallenge?: string; deviceSignature?: string },
  now = Date.now(),
): string | undefined {
  const { devicePublicKey, deviceChallenge, deviceSignature } = proof;
  if (
    devicePublicKey === undefined ||
    deviceChallenge === undefined ||
    deviceSignature === undefined ||
    !isDevicePublicKey(devicePublicKey)
  ) {
    return undefined;
  }
  return redeemMachineChallenge(
    box,
    { id: MACHINE_ENROLL_CHALLENGE_SUBJECT, devicePublicKey },
    deviceChallenge,
    deviceSignature,
    now,
  )
    ? devicePublicKey
    : undefined;
}
