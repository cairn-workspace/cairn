import { rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEVICE_TOKEN_PREFIX,
  PAIRED_DEVICE_CAP,
  PAIRING_CODE_CAP,
  PAIRING_CODE_TTL_MS,
} from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { makeTestTempDir } from '../../../scripts/testing/test-tmpdir.mjs';
import { openDbWithHandle } from '../src/db/client.js';
import { team } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import {
  createDeviceStreamRegistry,
  createPairedDevice,
  hasRoomForDevice,
  issuePairingGrant,
  listPairedDevices,
  listPairingGrants,
  pairedDeviceCount,
  pairedDeviceExists,
  pairedDeviceIdOfToken,
  pairFromGrant,
  redeemPairingGrant,
  revokePairedDevice,
  revokePairingGrant,
  touchPairedDevice,
} from '../src/services/machines/paired-devices.js';

const tempDirs: string[] = [];
const dbHandles: Array<{ close(): void }> = [];

afterEach(() => {
  for (const handle of dbHandles.splice(0)) handle.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createDb() {
  const dir = makeTestTempDir('cairn-paired-devices-');
  tempDirs.push(dir);
  const opened = openDbWithHandle(join(dir, 'server.db'));
  dbHandles.push(opened);
  opened.db.insert(team).values({ id: 'team-1', name: 'Team 1', createdAt: 1 }).run();
  opened.db.insert(team).values({ id: 'team-2', name: 'Team 2', createdAt: 1 }).run();
  return opened.db;
}

describe('paired-devices service', () => {
  test('issues, lists, revokes, and enforces cap on pairing grants', () => {
    const db = createDb();
    const baseNow = 1_700_000_000_000;

    const grants = [];
    for (let i = 0; i < PAIRING_CODE_CAP + 2; i += 1) {
      grants.push(issuePairingGrant(db, baseNow + i * 100));
    }

    const active = listPairingGrants(db, baseNow + 1000);
    expect(active).toHaveLength(PAIRING_CODE_CAP);
    expect(active.map((g) => g.id)).not.toContain(grants[0]?.id);
    expect(active.map((g) => g.id)).toContain(grants.at(-1)?.id);

    const last = grants.at(-1);
    expect(last).toBeDefined();
    if (!last) return;
    expect(last.expiresAt).toBe(baseNow + (PAIRING_CODE_CAP + 1) * 100 + PAIRING_CODE_TTL_MS);
    expect(revokePairingGrant(db, last.id, baseNow + 2000)).toBe(true);
    expect(revokePairingGrant(db, last.id, baseNow + 2001)).toBe(false);
    expect(revokePairingGrant(db, 'missing-grant', baseNow + 2001)).toBe(false);
    expect(redeemPairingGrant(db, last.code, baseNow + 2002)).toBe(false);
  });

  test('redeemPairingGrant is single-use and rejects expired or unknown codes', () => {
    const db = createDb();
    const baseNow = 1_700_000_000_000;
    const grant = issuePairingGrant(db, baseNow);

    expect(redeemPairingGrant(db, 'invalid-code', baseNow + 100)).toBe(false);
    expect(redeemPairingGrant(db, grant.code, grant.expiresAt + 1)).toBe(false);
    expect(redeemPairingGrant(db, grant.code, baseNow + 500)).toBe(true);
    expect(redeemPairingGrant(db, grant.code, baseNow + 600)).toBe(false);
  });

  test('pairFromGrant atomically pairs a device and rejects once PAIRED_DEVICE_CAP is reached', () => {
    const db = createDb();
    const grant = issuePairingGrant(db);

    expect(pairFromGrant(db, { code: 'wrong-code', teamId: 'team-1', name: 'Mac' })).toBeNull();
    expect(pairedDeviceCount(db)).toBe(0);

    const paired = pairFromGrant(db, { code: grant.code, teamId: 'team-1', name: 'MacBook Pro' });
    expect(paired).not.toBeNull();
    if (!paired) return;
    expect(paired.device.name).toBe('MacBook Pro');
    expect(paired.token.startsWith(DEVICE_TOKEN_PREFIX)).toBe(true);
    expect(paired.sessionToken.length).toBeGreaterThan(16);
    expect(paired.sessionExpiresAt).toBeGreaterThan(Date.now());
    expect(pairedDeviceExists(db, paired.device.id)).toBe(true);
    expect(listPairedDevices(db, 'team-1').map((d) => d.id)).toEqual([paired.device.id]);
    expect(listPairedDevices(db, 'team-2')).toEqual([]);

    expect(pairFromGrant(db, { code: grant.code, teamId: 'team-1', name: 'Replay' })).toBeNull();

    for (let i = 1; i < PAIRED_DEVICE_CAP; i += 1) {
      createPairedDevice(db, { teamId: 'team-1', name: `Device ${i}` });
    }
    expect(hasRoomForDevice(db)).toBe(false);
    const overflowGrant = issuePairingGrant(db);
    expect(() =>
      pairFromGrant(db, { code: overflowGrant.code, teamId: 'team-1', name: 'Overflow' }),
    ).toThrow(HttpError);
  });

  test('resolves device tokens, throttles lastSeenAt updates, and revokes scoped to team', () => {
    const db = createDb();
    const { device, token } = createPairedDevice(db, { teamId: 'team-1', name: 'Workstation' });
    const t0 = 1_700_000_000_000;

    expect(pairedDeviceIdOfToken(db, 'not-a-device-token', t0)).toBeNull();
    expect(pairedDeviceIdOfToken(db, `${DEVICE_TOKEN_PREFIX}unknown`, t0)).toBeNull();
    expect(pairedDeviceIdOfToken(db, token, t0)).toBe(device.id);
    expect(listPairedDevices(db, 'team-1')[0]?.lastSeenAt).toBe(t0);

    touchPairedDevice(db, device.id, t0 + 10_000);
    expect(listPairedDevices(db, 'team-1')[0]?.lastSeenAt).toBe(t0);

    touchPairedDevice(db, device.id, t0 + 61_000);
    expect(listPairedDevices(db, 'team-1')[0]?.lastSeenAt).toBe(t0 + 61_000);

    expect(revokePairedDevice(db, 'other-team', device.id)).toBe(false);
    expect(revokePairedDevice(db, 'team-1', device.id)).toBe(true);
    expect(pairedDeviceExists(db, device.id)).toBe(false);
    expect(pairedDeviceIdOfToken(db, token, t0 + 120_000)).toBeNull();
  });

  test('device stream registry binds, unbinds, and closes revoked device streams', () => {
    const registry = createDeviceStreamRegistry();
    let closedCount = 0;
    const close = () => {
      closedCount += 1;
    };

    const unbindNull = registry.bind(null, close);
    unbindNull();
    expect(registry.size()).toBe(0);
    expect(registry.isRevoked(null)).toBe(false);

    const unbind = registry.bind('dev-1', close);
    expect(registry.size()).toBe(1);
    unbind();
    expect(registry.size()).toBe(0);

    registry.bind('dev-2', close);
    registry.closeAll('dev-2');
    expect(closedCount).toBe(1);
    expect(registry.isRevoked('dev-2')).toBe(true);
    expect(registry.size()).toBe(0);

    registry.bind('dev-2', close);
    expect(closedCount).toBe(2);
  });
});
