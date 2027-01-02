import { randomBytes } from 'node:crypto';
import {
  enrollDisplayName,
  MACHINE_ENROLL_TTL_MS,
  normalizeEnrollCode,
  type PendingMachineEnrollment,
} from '@cairn/shared';
import { timingSafeBytesEqual } from '@cairn/shared/timing-safe';
import type { Db } from '../db/client.js';
import { sha256Hex } from '../lib/crypto.js';
import { HttpError } from '../lib/errors.js';
import { newRecordId } from '../lib/ids.js';
import type { TeamStreamHub } from '../system/events.js';
import {
  authorizeEnrollmentMachine,
  localEnrollmentRefusal,
  type MachineDeps,
} from './machines.js';

export interface EnrollmentEntry {
  teamId: string;
  name?: string;
  code: string;
  pollSecretHash: string;
  createdAt: number;
  hostKey?: string;
  legacyHostKeys?: string[];
  devicePublicKey?: string;
  fromLocalHost?: boolean;
  authorized?: boolean;
  rejected?: boolean;
  machine?: {
    machineId: string;
    token: string;
    teamId: string;
    serverUrl: string;
    fallbackServerUrls?: string[];
  };
}

export type EnrollmentBook = Map<string, EnrollmentEntry>;

const ENROLL_CAP = 100;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode(taken: ReadonlySet<string>): string {
  for (;;) {
    const code = [...randomBytes(8)].map((byte) => CODE_ALPHABET[byte & 31]).join('');
    if (!taken.has(code)) return code;
  }
}

function matchesPollSecret(expectedHash: string, provided: string): boolean {
  return timingSafeBytesEqual(
    Buffer.from(expectedHash, 'hex'),
    Buffer.from(sha256Hex(provided), 'hex'),
  );
}

export function createEnrollment(
  db: Db,
  enrollments: EnrollmentBook,
  input: {
    teamId: string;
    name?: string;
    hostKey?: string;
    legacyHostKeys?: readonly string[];
    devicePublicKey?: string;
    fromLocalHost: boolean;
  },
  now = Date.now(),
): { enrollId: string; code: string; pollSecret: string } {
  const refusal = localEnrollmentRefusal(db, {
    teamId: input.teamId,
    name: input.name,
    hostKey: input.hostKey,
    legacyHostKeys: input.legacyHostKeys,
    fromLocalHost: input.fromLocalHost,
  });
  if (refusal !== null) throw new HttpError(409, refusal);
  for (const [id, entry] of enrollments) {
    if (now - entry.createdAt > MACHINE_ENROLL_TTL_MS) enrollments.delete(id);
  }
  if (enrollments.size >= ENROLL_CAP) {
    throw new HttpError(429, 'too many pending enrollments; wait and retry');
  }
  const enrollId = newRecordId();
  const code = newCode(new Set([...enrollments.values()].map((entry) => entry.code)));
  const pollSecret = randomBytes(32).toString('base64url');
  enrollments.set(enrollId, {
    teamId: input.teamId,
    name: input.name,
    code,
    pollSecretHash: sha256Hex(pollSecret),
    createdAt: now,
    fromLocalHost: input.fromLocalHost,
    ...(input.hostKey !== undefined ? { hostKey: input.hostKey } : {}),
    ...(input.legacyHostKeys !== undefined ? { legacyHostKeys: [...input.legacyHostKeys] } : {}),
    ...(input.devicePublicKey !== undefined ? { devicePublicKey: input.devicePublicKey } : {}),
  });
  return { enrollId, code, pollSecret };
}

export function pollEnrollment(
  enrollments: EnrollmentBook,
  input: { enrollId: string; pollSecret?: string },
  now = Date.now(),
) {
  const pending = enrollments.get(input.enrollId);
  if (pending === undefined || now - pending.createdAt > MACHINE_ENROLL_TTL_MS) {
    if (pending !== undefined) enrollments.delete(input.enrollId);
    return { status: 'expired' as const };
  }
  if (
    input.pollSecret !== undefined &&
    !matchesPollSecret(pending.pollSecretHash, input.pollSecret)
  ) {
    throw new HttpError(403, 'invalid poll secret');
  }
  if (pending.rejected === true) return { status: 'rejected' as const };
  const name = enrollDisplayName(pending.name);
  if (pending.authorized === true) {
    if (input.pollSecret !== undefined && pending.machine !== undefined) {
      const machine = pending.machine;
      delete pending.machine;
      return { status: 'authorized' as const, machine };
    }
    return { status: 'authorized' as const, ...(name !== undefined ? { name } : {}) };
  }
  return {
    status: 'pending' as const,
    ...(name !== undefined ? { name } : {}),
    code: `${pending.code.slice(0, 4)}-${pending.code.slice(4)}`,
  };
}

export function peekEnrollmentFromLocalHost(
  enrollments: EnrollmentBook,
  ref: { enrollId?: string; code?: string },
): boolean | undefined {
  const entry =
    ref.enrollId !== undefined
      ? enrollments.get(ref.enrollId)
      : [...enrollments.values()].find(
          (candidate) => candidate.code === normalizeEnrollCode(ref.code ?? ''),
        );
  if (entry === undefined) return undefined;
  return entry.fromLocalHost === true;
}

export function confirmEnrollment(
  deps: MachineDeps,
  enrollments: EnrollmentBook,
  input: {
    enrollId?: string;
    code?: string;
    teamId: string;
    serverUrl: string;
    fallbackServerUrls?: string[];
    ownerApproved: boolean;
    retireToken?: string;
  },
  now = Date.now(),
) {
  const entry =
    input.enrollId !== undefined
      ? enrollments.get(input.enrollId)
      : [...enrollments.values()].find(
          (candidate) => candidate.code === normalizeEnrollCode(input.code ?? ''),
        );
  if (entry === undefined || now - entry.createdAt > MACHINE_ENROLL_TTL_MS) {
    throw new HttpError(404, 'enrollment unknown or expired');
  }
  if (entry.rejected === true) throw new HttpError(409, 'enrollment was rejected');
  if (entry.authorized === true || entry.machine !== undefined) {
    throw new HttpError(409, 'enrollment already authorized');
  }
  if (entry.teamId !== input.teamId) throw new HttpError(403, 'enrollment team mismatch');
  const machine = authorizeEnrollmentMachine(deps, {
    teamId: entry.teamId,
    name: entry.name ?? 'machine',
    serverUrl: input.serverUrl,
    ownerApproved: input.ownerApproved,
    fromLocalHost: entry.fromLocalHost === true,
    ...(entry.hostKey !== undefined ? { hostKey: entry.hostKey } : {}),
    ...(entry.legacyHostKeys !== undefined ? { legacyHostKeys: entry.legacyHostKeys } : {}),
    ...(entry.devicePublicKey !== undefined ? { devicePublicKey: entry.devicePublicKey } : {}),
    ...(input.retireToken !== undefined ? { retireToken: input.retireToken } : {}),
  });
  const enrolled = {
    ...machine,
    ...(input.fallbackServerUrls !== undefined && input.fallbackServerUrls.length > 0
      ? { fallbackServerUrls: input.fallbackServerUrls }
      : {}),
  };
  entry.authorized = true;
  entry.machine = enrolled;
  return enrolled;
}

export function listPendingEnrollments(
  enrollments: EnrollmentBook,
  teamId: string,
  now = Date.now(),
): PendingMachineEnrollment[] {
  const pending: PendingMachineEnrollment[] = [];
  for (const [enrollId, entry] of enrollments) {
    if (entry.teamId !== teamId || entry.authorized === true || entry.rejected === true) continue;
    if (now - entry.createdAt > MACHINE_ENROLL_TTL_MS) continue;
    const name = enrollDisplayName(entry.name);
    pending.push({
      enrollId,
      ...(name !== undefined ? { name } : {}),
      code: `${entry.code.slice(0, 4)}-${entry.code.slice(4)}`,
      createdAt: entry.createdAt,
      expiresAt: entry.createdAt + MACHINE_ENROLL_TTL_MS,
    });
  }
  return pending.sort((a, b) => a.createdAt - b.createdAt);
}

export function rejectEnrollment(
  enrollments: EnrollmentBook,
  input: { enrollId: string; teamId: string },
  now = Date.now(),
): void {
  const entry = enrollments.get(input.enrollId);
  if (
    entry === undefined ||
    entry.teamId !== input.teamId ||
    now - entry.createdAt > MACHINE_ENROLL_TTL_MS
  ) {
    throw new HttpError(404, 'enrollment unknown or expired');
  }
  if (entry.authorized === true || entry.machine !== undefined) {
    throw new HttpError(409, 'enrollment already authorized');
  }
  entry.rejected = true;
}

export function publishEnrollmentsChanged(hub: TeamStreamHub, teamId: string): void {
  hub.publish(teamId, () => ({ type: 'machine_enrollments' }));
}

export function publishEnrollmentsChangedAtExpiry(hub: TeamStreamHub, teamId: string): void {
  setTimeout(() => publishEnrollmentsChanged(hub, teamId), MACHINE_ENROLL_TTL_MS + 100).unref();
}
