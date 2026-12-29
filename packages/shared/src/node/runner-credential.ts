import {
  createPrivateKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { z } from 'zod';
import { deviceJsonSchema, type MachineJson } from '../protocol/executor.js';
import {
  MACHINE_CREDENTIAL_SIGNATURE_PURPOSE,
  MACHINE_ENROLL_CHALLENGE_SUBJECT,
  machineCredentialChallengeResponseSchema,
  machineCredentialTokenResponseSchema,
} from '../protocol/machine-wire.js';
import { DEVICE_ID_PATTERN } from '../ui-tokens/brand.js';

const REQUEST_TIMEOUT_MS = 10_000;
const PRIVATE_FILE_MODE = 0o600;

export interface DeviceKey {
  publicKey: string;
  privateKey: KeyObject;
}

export interface MintedAccessToken {
  token: string;
  expiresInMs: number;
}

export type BindOutcome = 'bound' | 'unsupported' | 'rejected';
export type MintOutcome = MintedAccessToken | 'rejected';

function deviceJsonPath(home: string): string {
  return join(home, 'device.json');
}

function readDeviceJson(home: string): z.infer<typeof deviceJsonSchema> | undefined {
  try {
    const parsed = deviceJsonSchema.safeParse(
      JSON.parse(readFileSync(deviceJsonPath(home), 'utf8')),
    );
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function writeDeviceJson(home: string, value: z.infer<typeof deviceJsonSchema>): void {
  const path = deviceJsonPath(home);
  const temp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  mkdirSync(home, { recursive: true, mode: 0o700 });
  writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, { mode: PRIVATE_FILE_MODE });
  chmodSync(temp, PRIVATE_FILE_MODE);
  renameSync(temp, path);
}

function toDeviceKey(file: z.infer<typeof deviceJsonSchema>): DeviceKey | undefined {
  if (file.devicePublicKey === undefined || file.devicePrivateKey === undefined) return undefined;
  try {
    return {
      publicKey: file.devicePublicKey,
      privateKey: createPrivateKey({
        key: Buffer.from(file.devicePrivateKey, 'base64url'),
        format: 'der',
        type: 'pkcs8',
      }),
    };
  } catch {
    return undefined;
  }
}

export function readDeviceKey(home: string): DeviceKey | undefined {
  const file = readDeviceJson(home);
  return file === undefined ? undefined : toDeviceKey(file);
}

export function ensureDeviceKey(home: string): DeviceKey {
  const file = readDeviceJson(home);
  const existing = file === undefined ? undefined : toDeviceKey(file);
  if (existing !== undefined) return existing;
  const pair = generateKeyPairSync('ed25519');
  const publicKey = pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
  const privateKey = pair.privateKey.export({ format: 'der', type: 'pkcs8' }).toString('base64url');
  const deviceId = file?.deviceId ?? randomBytes(16).toString('hex');
  if (!DEVICE_ID_PATTERN.test(deviceId)) throw new Error('device id is malformed');
  writeDeviceJson(home, { deviceId, devicePublicKey: publicKey, devicePrivateKey: privateKey });
  return { publicKey, privateKey: pair.privateKey };
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  body: unknown,
  bearer?: string,
): Promise<Response> {
  return fetchImpl(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
    },
    body: JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

export interface DeviceProof {
  devicePublicKey: string;
  deviceChallenge: string;
  deviceSignature: string;
}

export async function proveDeviceKey(
  origin: string,
  key: DeviceKey,
  fetchImpl: typeof fetch = fetch,
): Promise<DeviceProof | undefined> {
  try {
    const res = await postJson(fetchImpl, `${origin}/api/machine/credential/challenge`, {
      machineId: MACHINE_ENROLL_CHALLENGE_SUBJECT,
    });
    if (!res.ok) return undefined;
    const { challenge } = machineCredentialChallengeResponseSchema.parse(await res.json());
    return {
      devicePublicKey: key.publicKey,
      deviceChallenge: challenge,
      deviceSignature: signChallenge(key, MACHINE_ENROLL_CHALLENGE_SUBJECT, challenge),
    };
  } catch {
    return undefined;
  }
}

function signChallenge(key: DeviceKey, subject: string, challenge: string): string {
  return sign(
    null,
    Buffer.from(`${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\n${subject}\n${challenge}`, 'utf8'),
    key.privateKey,
  ).toString('base64url');
}

export async function bindDeviceKey(
  origin: string,
  pairingToken: string,
  key: DeviceKey,
  fetchImpl: typeof fetch = fetch,
): Promise<BindOutcome> {
  const res = await postJson(
    fetchImpl,
    `${origin}/api/machine/credential/bind`,
    { devicePublicKey: key.publicKey },
    pairingToken,
  );
  if (res.ok) return 'bound';
  if (res.status === 404 || res.status === 405) return 'unsupported';
  if (res.status === 401 || res.status === 403) return 'rejected';
  throw new Error(`bind device key failed: ${res.status}`);
}

export async function mintAccessToken(
  origin: string,
  machineId: string,
  key: DeviceKey,
  fetchImpl: typeof fetch = fetch,
): Promise<MintOutcome> {
  const challengeRes = await postJson(fetchImpl, `${origin}/api/machine/credential/challenge`, {
    machineId,
  });
  if (!challengeRes.ok) throw new Error(`credential challenge failed: ${challengeRes.status}`);
  const { challenge } = machineCredentialChallengeResponseSchema.parse(await challengeRes.json());
  const signature = signChallenge(key, machineId, challenge);
  const tokenRes = await postJson(fetchImpl, `${origin}/api/machine/credential/token`, {
    machineId,
    challenge,
    signature,
  });
  if (tokenRes.status === 401 || tokenRes.status === 403) return 'rejected';
  if (!tokenRes.ok) throw new Error(`credential token failed: ${tokenRes.status}`);
  return machineCredentialTokenResponseSchema.parse(await tokenRes.json());
}

export async function storedMachineBearer(
  home: string,
  machine: Pick<MachineJson, 'machineId' | 'token'>,
  origin: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  const key = readDeviceKey(home);
  if (key !== undefined) {
    try {
      const minted = await mintAccessToken(origin, machine.machineId, key, fetchImpl);
      if (minted !== 'rejected') return minted.token;
    } catch {
      return machine.token;
    }
  }
  return machine.token;
}
