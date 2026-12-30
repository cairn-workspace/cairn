import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { MACHINE_CREDENTIAL_SIGNATURE_PURPOSE } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import {
  findMachineByBearer,
  MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS,
  MACHINE_ACCESS_TOKEN_TTL_MS,
  mintMachineAccessToken,
  newMachineChallenge,
} from '../src/services/machines/machine-credential.js';
import { deleteMachineRecord } from '../src/services/machines/machine-revoke.js';
import { bootServer, createTestApiKey, type TestServer } from './helpers.js';

const OWNER_TOKEN = 'cairn-owner-credential-tests';

interface DeviceKey {
  publicKey: string;
  privateKey: KeyObject;
}

function newDeviceKey(): DeviceKey {
  const pair = generateKeyPairSync('ed25519');
  return {
    publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    privateKey: pair.privateKey,
  };
}

function post(s: TestServer, path: string, body: unknown, cred?: string): Promise<Response> {
  return Promise.resolve(
    s.app.request(path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cred === undefined ? {} : { authorization: `Bearer ${cred}` }),
      },
      body: JSON.stringify(body),
    }),
  );
}

function get(s: TestServer, path: string, cred: string): Promise<Response> {
  return Promise.resolve(s.app.request(path, { headers: { authorization: `Bearer ${cred}` } }));
}

function newApiKey(s: TestServer, name: string): string {
  return createTestApiKey(s, {
    teamId: s.team.id,
    name: `key-${name}`,
    gitAccess: false,
    mcpAccess: false,
    machineAccess: true,
    toolGrants: { read: [], write: [] },
  }).plaintext;
}

async function enroll(
  s: TestServer,
  name: string,
  key = newApiKey(s, name),
): Promise<{ machineId: string; token: string }> {
  const res = await post(s, '/api/machine/enroll', { teamId: s.team.id, name }, key);
  expect(res.status).toBe(200);
  return (await res.json()) as { machineId: string; token: string };
}

async function mint(
  s: TestServer,
  machineId: string,
  device: DeviceKey,
  challengeOverride?: string,
): Promise<Response> {
  const challenge =
    challengeOverride ??
    (
      (await (await post(s, '/api/machine/credential/challenge', { machineId })).json()) as {
        challenge: string;
      }
    ).challenge;
  const signature = sign(
    null,
    Buffer.from(`${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\n${machineId}\n${challenge}`),
    device.privateKey,
  ).toString('base64url');
  return post(s, '/api/machine/credential/token', { machineId, challenge, signature });
}

async function proof(s: TestServer, device: DeviceKey, publicKeyOf = device.publicKey) {
  const res = await post(s, '/api/machine/credential/challenge', { machineId: 'enroll' });
  const { challenge } = (await res.json()) as { challenge: string };
  const signature = sign(
    null,
    Buffer.from(`${MACHINE_CREDENTIAL_SIGNATURE_PURPOSE}\nenroll\n${challenge}`),
    device.privateKey,
  ).toString('base64url');
  return { devicePublicKey: publicKeyOf, deviceChallenge: challenge, deviceSignature: signature };
}

async function boundRunner(s: TestServer, name: string) {
  const paired = await enroll(s, name);
  const device = newDeviceKey();
  const bound = await post(
    s,
    '/api/machine/credential/bind',
    { devicePublicKey: device.publicKey },
    paired.token,
  );
  expect(bound.status).toBe(200);
  const issued = await mint(s, paired.machineId, device);
  expect(issued.status).toBe(200);
  const { token } = (await issued.json()) as { token: string };
  return { ...paired, device, access: token };
}

describe('machine device credentials', () => {
  test('a bound Runner trades a signed challenge for a ten minute access token', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-a');
    const me = await get(s, '/api/machine/me', r.access);
    expect(me.status).toBe(200);
    expect(((await me.json()) as { id: string }).id).toBe(r.machineId);
    const stored = s.db.select().from(machineTable).where(eq(machineTable.id, r.machineId)).get();
    expect(stored?.devicePublicKey).toBe(r.device.publicKey);
  });

  test('a Runner that has not bound a key keeps working with its pairing token', async () => {
    const s = bootServer();
    const paired = await enroll(s, 'host-legacy');
    expect((await get(s, '/api/machine/me', paired.token)).status).toBe(200);
  });

  test('binding spends the pairing token: it stops authenticating and cannot bind a second key', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-b');
    expect((await get(s, '/api/machine/me', r.token)).status).toBe(401);
    const second = await post(
      s,
      '/api/machine/credential/bind',
      { devicePublicKey: newDeviceKey().publicKey },
      r.token,
    );
    expect(second.status).toBe(401);
    const stored = s.db.select().from(machineTable).where(eq(machineTable.id, r.machineId)).get();
    expect(stored?.devicePublicKey).toBe(r.device.publicKey);
  });

  test('an access token cannot be used to bind a different key', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-c');
    const res = await post(
      s,
      '/api/machine/credential/bind',
      { devicePublicKey: newDeviceKey().publicKey },
      r.access,
    );
    expect(res.status).toBe(401);
  });

  test('wrong key, replayed challenge, expired challenge and unknown machine get no token', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-d');
    expect((await mint(s, r.machineId, newDeviceKey())).status).toBe(401);
    const challenge = (
      (await (
        await post(s, '/api/machine/credential/challenge', { machineId: r.machineId })
      ).json()) as {
        challenge: string;
      }
    ).challenge;
    expect((await mint(s, r.machineId, r.device, challenge)).status).toBe(200);
    expect((await mint(s, r.machineId, r.device, challenge)).status).toBe(401);
    const stale = newMachineChallenge(s.secretBox, r.machineId, Date.now() - 120_000);
    expect((await mint(s, r.machineId, r.device, stale)).status).toBe(401);
    const otherMachine = newMachineChallenge(s.secretBox, 'someone-else');
    expect((await mint(s, r.machineId, r.device, otherMachine)).status).toBe(401);
    expect((await mint(s, 'no-such-machine', r.device)).status).toBe(401);
  });

  test('a token past its expiry grace is refused on the server clock but an in-flight request is not cut off', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-e');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, r.machineId)).get();
    if (row === undefined) throw new Error('missing row');
    const longAgo =
      Date.now() - MACHINE_ACCESS_TOKEN_TTL_MS - MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS - 1_000;
    const expired = mintMachineAccessToken(s.secretBox, row, longAgo).token;
    expect((await get(s, '/api/machine/me', expired)).status).toBe(401);
    expect(findMachineByBearer(s.db, s.secretBox, expired)).toBeUndefined();
    expect(findMachineByBearer(s.db, s.secretBox, expired, { allowExpired: true })?.id).toBe(
      r.machineId,
    );
  });

  test('a token that lapsed while renewals failed across a deploy keeps serving through the grace window', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-e2');
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, r.machineId)).get();
    if (row === undefined) throw new Error('missing row');
    const mintedAt = Date.now() - MACHINE_ACCESS_TOKEN_TTL_MS - 1_000;
    const lapsed = mintMachineAccessToken(s.secretBox, row, mintedAt).token;
    expect((await get(s, '/api/machine/me', lapsed)).status).toBe(200);
    const expiry = mintedAt + MACHINE_ACCESS_TOKEN_TTL_MS;
    expect(
      findMachineByBearer(s.db, s.secretBox, lapsed, {
        now: expiry + MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS - 1,
      })?.id,
    ).toBe(r.machineId);
    expect(
      findMachineByBearer(s.db, s.secretBox, lapsed, {
        now: expiry + MACHINE_ACCESS_TOKEN_EXPIRY_GRACE_MS,
      }),
    ).toBeUndefined();
  });

  test('the expiry grace never outlives a revoke or a re-pair', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const key = newApiKey(s, 'host-e3');
    const first = await enroll(s, 'host-e3', key);
    const device = newDeviceKey();
    await post(
      s,
      '/api/machine/credential/bind',
      { devicePublicKey: device.publicKey },
      first.token,
    );
    const row = s.db.select().from(machineTable).where(eq(machineTable.id, first.machineId)).get();
    if (row === undefined) throw new Error('missing row');
    const lapsed = mintMachineAccessToken(
      s.secretBox,
      row,
      Date.now() - MACHINE_ACCESS_TOKEN_TTL_MS - 1_000,
    ).token;
    expect((await get(s, '/api/machine/me', lapsed)).status).toBe(200);
    const repaired = await enroll(s, 'host-e3', key);
    expect(repaired.machineId).toBe(first.machineId);
    expect((await get(s, '/api/machine/me', lapsed)).status).toBe(401);

    const other = await boundRunner(s, 'host-e4');
    const otherRow = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, other.machineId))
      .get();
    if (otherRow === undefined) throw new Error('missing row');
    const otherLapsed = mintMachineAccessToken(
      s.secretBox,
      otherRow,
      Date.now() - MACHINE_ACCESS_TOKEN_TTL_MS - 1_000,
    ).token;
    expect((await get(s, '/api/machine/me', otherLapsed)).status).toBe(200);
    deleteMachineRecord(s.db, s.team.id, other.machineId);
    s.machineHub.revokeMachine(other.machineId);
    expect((await get(s, '/api/machine/me', otherLapsed)).status).toBe(401);
  });

  test('a tampered or foreign-key token is refused', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-f');
    const parts = r.access.split('.');
    const forged = [parts[0], parts[1], String(Number(parts[2]) + 600_000), parts[3]].join('.');
    expect((await get(s, '/api/machine/me', forged)).status).toBe(401);
    const other = bootServer();
    expect((await get(other, '/api/machine/me', r.access)).status).toBe(401);
  });

  test('the same access token still verifies after the server restarts', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-g');
    const restarted = findMachineByBearer(s.db, s.secretBox, r.access);
    expect(restarted?.id).toBe(r.machineId);
  });

  test('deleting the Runner from the app ends its access token and renewals at once', async () => {
    const s = bootServer({ authToken: OWNER_TOKEN });
    const r = await boundRunner(s, 'host-h');
    deleteMachineRecord(s.db, s.team.id, r.machineId);
    s.machineHub.revokeMachine(r.machineId);
    expect((await get(s, '/api/machine/me', r.access)).status).toBe(401);
    expect((await mint(s, r.machineId, r.device)).status).toBe(401);
  });

  test('re-pairing the same computer invalidates the old key and tokens until the new bind', async () => {
    const s = bootServer();
    const key = newApiKey(s, 'host-i');
    const first = await enroll(s, 'host-i', key);
    const device = newDeviceKey();
    expect(
      (
        await post(
          s,
          '/api/machine/credential/bind',
          { devicePublicKey: device.publicKey },
          first.token,
        )
      ).status,
    ).toBe(200);
    const access = ((await (await mint(s, first.machineId, device)).json()) as { token: string })
      .token;
    const repaired = await enroll(s, 'host-i', key);
    expect(repaired.machineId).toBe(first.machineId);
    expect((await get(s, '/api/machine/me', access)).status).toBe(401);
    expect((await mint(s, first.machineId, device)).status).toBe(401);
    const next = newDeviceKey();
    expect(
      (
        await post(
          s,
          '/api/machine/credential/bind',
          { devicePublicKey: next.publicKey },
          repaired.token,
        )
      ).status,
    ).toBe(200);
    expect((await mint(s, first.machineId, next)).status).toBe(200);
  });

  test('a Runner without a host key (Windows) that re-pairs with its bound key keeps one row', async () => {
    const s = bootServer();
    const device = newDeviceKey();
    const pair = async (name: string) => {
      const start = await post(s, '/api/machine/enroll/start', {
        name,
        ...(await proof(s, device)),
      });
      expect(start.status).toBe(200);
      const { enrollId } = (await start.json()) as { enrollId: string };
      const confirmed = await post(s, '/api/machine/enroll/confirm', { enrollId });
      expect(confirmed.status).toBe(200);
      return ((await confirmed.json()) as { machine: { machineId: string; token: string } })
        .machine;
    };
    const first = await pair('win-box');
    expect(
      (
        await post(
          s,
          '/api/machine/credential/bind',
          { devicePublicKey: device.publicKey },
          first.token,
        )
      ).status,
    ).toBe(200);
    const again = await pair('win-box-renamed');
    expect(again.machineId).toBe(first.machineId);
    const rows = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.teamId, s.team.id))
      .all()
      .filter((row) => row.kind === 'remote' && row.retiredAt === null);
    expect(rows).toHaveLength(1);
  });

  test('a Runner that never bound a key is still matched by its host key', async () => {
    const s = bootServer();
    const hostKey = 'a'.repeat(64);
    const pair = async (name: string) => {
      const start = await post(s, '/api/machine/enroll/start', { name, hostKey });
      const { enrollId } = (await start.json()) as { enrollId: string };
      const confirmed = await post(s, '/api/machine/enroll/confirm', { enrollId });
      return ((await confirmed.json()) as { machine: { machineId: string } }).machine;
    };
    const first = await pair('mac-box');
    expect((await pair('mac-box-renamed')).machineId).toBe(first.machineId);
  });

  test('presenting a bound public key without its private key does not take the row', async () => {
    const s = bootServer();
    const victim = newDeviceKey();
    const pairWith = async (name: string, body: Record<string, unknown>) => {
      const start = await post(s, '/api/machine/enroll/start', { name, ...body });
      const { enrollId } = (await start.json()) as { enrollId: string };
      const confirmed = await post(s, '/api/machine/enroll/confirm', { enrollId });
      return ((await confirmed.json()) as { machine: { machineId: string; token: string } })
        .machine;
    };
    const first = await pairWith('victim-box', await proof(s, victim));
    await post(
      s,
      '/api/machine/credential/bind',
      { devicePublicKey: victim.publicKey },
      first.token,
    );
    const attacker = newDeviceKey();
    const bare = await pairWith('other-box', { devicePublicKey: victim.publicKey });
    expect(bare.machineId).not.toBe(first.machineId);
    const forged = await pairWith('third-box', await proof(s, attacker, victim.publicKey));
    expect(forged.machineId).not.toBe(first.machineId);
    const reused = await proof(s, victim);
    expect((await pairWith('fourth-box', reused)).machineId).toBe(first.machineId);
    const replay = await pairWith('fifth-box', reused);
    expect(replay.machineId).not.toBe(first.machineId);
    const stored = s.db
      .select()
      .from(machineTable)
      .where(eq(machineTable.id, first.machineId))
      .get();
    expect(stored?.devicePublicKey).toBeNull();
  });

  test('two challenges minted in the same millisecond are distinct and both redeem to 200', async () => {
    const s = bootServer();
    const r = await boundRunner(s, 'host-same-ms');
    const fixedNow = Date.now();
    const c1 = newMachineChallenge(s.secretBox, r.machineId, fixedNow);
    const c2 = newMachineChallenge(s.secretBox, r.machineId, fixedNow);
    expect(c1).not.toBe(c2);
    expect((await mint(s, r.machineId, r.device, c1)).status).toBe(200);
    expect((await mint(s, r.machineId, r.device, c2)).status).toBe(200);
    expect((await mint(s, r.machineId, r.device, c1)).status).toBe(401);
  });
});
