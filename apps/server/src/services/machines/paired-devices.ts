import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  DEVICE_TOKEN_PREFIX,
  maskDeviceToken,
  PAIRED_DEVICE_CAP,
  PAIRING_CODE_CAP,
  PAIRING_CODE_TTL_MS,
  type PairedDevice,
} from '@cairn/shared';
import { and, asc, count, eq, gt, isNotNull, isNull, lte, or } from 'drizzle-orm';
import type { Context } from 'hono';
import type { Db } from '../../db/client.js';
import { browserSession, pairedDevice, pairingGrant, pushSubscription } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { hashCredential } from '../../lib/hash.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { pairedDeviceIdOf } from '../../lib/token-auth.js';
import { issueBrowserSession } from './browser-session.js';

const LAST_SEEN_RESOLUTION_MS = 60_000;
const CODE_BYTES = 24;
const TOKEN_BYTES = 32;

function toView(row: typeof pairedDevice.$inferSelect): PairedDevice {
  return {
    id: row.id,
    name: row.name,
    masked: row.masked,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
  };
}

export function pairedDeviceCount(db: Db): number {
  return db.select({ n: count() }).from(pairedDevice).get()?.n ?? 0;
}

export function hasRoomForDevice(db: Db): boolean {
  return pairedDeviceCount(db) < PAIRED_DEVICE_CAP;
}

export function createPairedDevice(
  db: Db,
  input: { teamId: string; name: string },
): { device: PairedDevice; token: string } {
  const token = `${DEVICE_TOKEN_PREFIX}${randomBytes(TOKEN_BYTES).toString('hex')}`;
  const row = {
    id: newRecordId(),
    teamId: input.teamId,
    name: input.name,
    tokenHash: hashCredential(token),
    masked: maskDeviceToken(token),
    createdAt: nowMs(),
    lastSeenAt: null,
  };
  db.insert(pairedDevice).values(row).run();
  return { device: toView(row), token };
}

export function listPairedDevices(db: Db, teamId: string): PairedDevice[] {
  return db
    .select()
    .from(pairedDevice)
    .where(eq(pairedDevice.teamId, teamId))
    .orderBy(asc(pairedDevice.createdAt))
    .all()
    .map(toView);
}

export interface DeviceStreamRegistry {
  bind(deviceId: string | null, close: () => void): () => void;
  closeAll(deviceId: string): void;
  isRevoked(deviceId: string | null): boolean;
  size(): number;
}

const REVOKED_MEMORY = 1000;

export function createDeviceStreamRegistry(): DeviceStreamRegistry {
  const open = new Map<string, Set<() => void>>();
  const revoked = new Set<string>();
  return {
    bind(deviceId, close) {
      if (deviceId === null) return () => {};
      if (revoked.has(deviceId)) {
        close();
        return () => {};
      }
      const closers = open.get(deviceId) ?? new Set<() => void>();
      closers.add(close);
      open.set(deviceId, closers);
      return () => {
        closers.delete(close);
        if (closers.size === 0) open.delete(deviceId);
      };
    },
    closeAll(deviceId) {
      revoked.add(deviceId);
      if (revoked.size > REVOKED_MEMORY) {
        const oldest = revoked.values().next().value;
        if (oldest !== undefined) revoked.delete(oldest);
      }
      for (const close of [...(open.get(deviceId) ?? [])]) close();
      open.delete(deviceId);
    },
    isRevoked: (deviceId) => deviceId !== null && revoked.has(deviceId),
    size: () => [...open.values()].reduce((total, closers) => total + closers.size, 0),
  };
}

const deviceStreamRegistries = new WeakMap<Db, DeviceStreamRegistry>();
const lastTouchedByDb = new WeakMap<Db, Map<string, number>>();

function lastTouchedOf(db: Db): Map<string, number> {
  let touched = lastTouchedByDb.get(db);
  if (touched === undefined) {
    touched = new Map();
    lastTouchedByDb.set(db, touched);
  }
  return touched;
}

export function deviceStreamsOf(db: Db): DeviceStreamRegistry {
  let registry = deviceStreamRegistries.get(db);
  if (registry === undefined) {
    registry = createDeviceStreamRegistry();
    deviceStreamRegistries.set(db, registry);
  }
  return registry;
}

declare module 'hono' {
  interface ContextVariableMap {
    deviceStreams: DeviceStreamRegistry;
  }
}

export function assertDeviceActive(c: Context): void {
  const streams = c.get('deviceStreams');
  if (streams === undefined) {
    throw new HttpError(500, 'device stream registry unavailable');
  }
  if (streams.isRevoked(pairedDeviceIdOf(c))) {
    throw new HttpError(401, 'this device was revoked');
  }
}

export function pairedDeviceExists(db: Db, id: string): boolean {
  return (
    db.select({ id: pairedDevice.id }).from(pairedDevice).where(eq(pairedDevice.id, id)).get() !==
    undefined
  );
}

export interface IssuedPairingGrant {
  id: string;
  code: string;
  expiresAt: number;
}

export interface PairingGrantView {
  id: string;
  expiresAt: number;
  createdAt: number;
}

export function issuePairingGrant(db: Db, now = nowMs()): IssuedPairingGrant {
  db.delete(pairingGrant)
    .where(
      or(
        isNotNull(pairingGrant.revokedAt),
        isNotNull(pairingGrant.redeemedAt),
        lte(pairingGrant.expiresAt, now),
      ),
    )
    .run();
  const active = db
    .select()
    .from(pairingGrant)
    .where(and(isNull(pairingGrant.revokedAt), isNull(pairingGrant.redeemedAt)))
    .all()
    .filter((row) => row.expiresAt > now);
  const overflow = active.length - PAIRING_CODE_CAP + 1;
  if (overflow > 0) {
    for (const row of active.slice(0, overflow)) {
      db.update(pairingGrant).set({ revokedAt: now }).where(eq(pairingGrant.id, row.id)).run();
    }
  }
  const code = randomBytes(CODE_BYTES).toString('base64url');
  const id = newRecordId();
  const expiresAt = now + PAIRING_CODE_TTL_MS;
  db.insert(pairingGrant)
    .values({
      id,
      codeHash: hashCredential(code),
      expiresAt,
      createdAt: now,
    })
    .run();
  return { id, code, expiresAt };
}

export function listPairingGrants(db: Db, now = nowMs()): PairingGrantView[] {
  return db
    .select()
    .from(pairingGrant)
    .where(and(isNull(pairingGrant.revokedAt), isNull(pairingGrant.redeemedAt)))
    .all()
    .filter((row) => row.expiresAt > now)
    .map((row) => ({ id: row.id, expiresAt: row.expiresAt, createdAt: row.createdAt }));
}

export function revokePairingGrant(db: Db, id: string, now = nowMs()): boolean {
  const row = db.select().from(pairingGrant).where(eq(pairingGrant.id, id)).get();
  if (row === undefined || row.revokedAt !== null || row.redeemedAt !== null) return false;
  db.update(pairingGrant).set({ revokedAt: now }).where(eq(pairingGrant.id, id)).run();
  return true;
}

export function pairFromGrant(
  db: Db,
  input: { code: string; teamId: string; name: string },
): { device: PairedDevice; token: string; sessionToken: string; sessionExpiresAt: number } | null {
  return db.transaction((tx) => {
    if (!hasRoomForDevice(tx)) {
      throw new HttpError(409, 'too many paired devices; revoke one first');
    }
    if (!redeemPairingGrant(tx, input.code)) return null;
    const created = createPairedDevice(tx, { teamId: input.teamId, name: input.name });
    const session = issueBrowserSession(tx, 'device', created.device.id);
    return {
      device: created.device,
      token: created.token,
      sessionToken: session.token,
      sessionExpiresAt: session.expiresAt,
    };
  });
}

export function redeemPairingGrant(db: Db, code: string, now = nowMs()): boolean {
  const providedHash = Buffer.from(hashCredential(code), 'hex');
  const active = db
    .select({ id: pairingGrant.id, codeHash: pairingGrant.codeHash })
    .from(pairingGrant)
    .where(
      and(
        isNull(pairingGrant.revokedAt),
        isNull(pairingGrant.redeemedAt),
        gt(pairingGrant.expiresAt, now),
      ),
    )
    .all();
  let matchedId: string | null = null;
  for (const row of active) {
    const candidateHash = Buffer.from(row.codeHash, 'hex');
    if (
      candidateHash.byteLength === providedHash.byteLength &&
      timingSafeEqual(candidateHash, providedHash)
    ) {
      matchedId = row.id;
    }
  }
  if (matchedId === null) return false;
  return (
    db
      .update(pairingGrant)
      .set({ redeemedAt: now })
      .where(
        and(
          eq(pairingGrant.id, matchedId),
          isNull(pairingGrant.revokedAt),
          isNull(pairingGrant.redeemedAt),
          gt(pairingGrant.expiresAt, now),
        ),
      )
      .run().changes === 1
  );
}

export function revokePairedDevice(db: Db, teamId: string, id: string): boolean {
  const row = db.select().from(pairedDevice).where(eq(pairedDevice.id, id)).get();
  if (row === undefined || row.teamId !== teamId) return false;
  db.transaction((tx) => {
    tx.delete(browserSession).where(eq(browserSession.deviceId, id)).run();
    tx.delete(pushSubscription).where(eq(pushSubscription.pairedDeviceId, id)).run();
    tx.delete(pairedDevice).where(eq(pairedDevice.id, id)).run();
  });
  deviceStreamsOf(db).closeAll(id);
  lastTouchedByDb.get(db)?.delete(id);
  return true;
}

export function touchPairedDevice(db: Db, id: string, now = nowMs()): void {
  const touched = lastTouchedOf(db);
  const prev = touched.get(id);
  if (prev !== undefined && now - prev < LAST_SEEN_RESOLUTION_MS) return;
  const result = db
    .update(pairedDevice)
    .set({ lastSeenAt: now })
    .where(
      and(
        eq(pairedDevice.id, id),
        or(
          isNull(pairedDevice.lastSeenAt),
          lte(pairedDevice.lastSeenAt, now - LAST_SEEN_RESOLUTION_MS),
        ),
      ),
    )
    .run();
  if (result.changes > 0) {
    touched.set(id, now);
    return;
  }
  const existing = db
    .select({ lastSeenAt: pairedDevice.lastSeenAt })
    .from(pairedDevice)
    .where(eq(pairedDevice.id, id))
    .get();
  if (existing?.lastSeenAt != null) {
    touched.set(id, existing.lastSeenAt);
  }
}

export function pairedDeviceIdOfToken(db: Db, plaintext: string, now = nowMs()): string | null {
  if (!plaintext.startsWith(DEVICE_TOKEN_PREFIX)) return null;
  const row = db
    .select()
    .from(pairedDevice)
    .where(eq(pairedDevice.tokenHash, hashCredential(plaintext)))
    .get();
  if (row === undefined) return null;
  if (row.lastSeenAt !== null && now - row.lastSeenAt < LAST_SEEN_RESOLUTION_MS) {
    lastTouchedOf(db).set(row.id, row.lastSeenAt);
    return row.id;
  }
  touchPairedDevice(db, row.id, now);
  return row.id;
}
