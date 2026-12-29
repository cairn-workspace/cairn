import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import {
  buildApnsPayload,
  createApnsJwt,
  formatApnsEndpoint,
  loadApnsConfigFromEnv,
  parseApnsEndpoint,
  sendApnsNotification,
} from '../src/integrations/notifications/apns.js';
import { sendPushToUser } from '../src/integrations/notifications/push.js';
import { bootServer, req } from './helpers.js';

function makeTestApnsKey(): string {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
}

function makeTestApnsKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  return {
    privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    publicKey,
  };
}

describe('APNs wake push (#6832)', () => {
  it('formats and parses APNs endpoints and rejects invalid tokens', () => {
    const token = 'a'.repeat(64);
    const ep = formatApnsEndpoint(token.toUpperCase(), 'sandbox');
    expect(ep).toBe(`apns://sandbox/${token}`);
    expect(parseApnsEndpoint(ep)).toEqual({ environment: 'sandbox', deviceToken: token });
    expect(parseApnsEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBeNull();
    expect(parseApnsEndpoint('apns://production/not-hex!')).toBeNull();
  });

  it('signs valid ES256 APNs provider JWTs and builds wake+approval payloads', () => {
    const { privateKeyPem, publicKey } = makeTestApnsKeyPair();
    const config = {
      keyId: 'KEY1234567',
      teamId: 'TEAM123456',
      bundleId: 'dev.cairn.nsh',
      privateKeyPem,
    };
    const jwt = createApnsJwt(config, 1_700_000_000);
    const parts = jwt.split('.');
    expect(parts).toHaveLength(3);
    const header = JSON.parse(Buffer.from(parts[0] ?? '', 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1] ?? '', 'base64url').toString('utf8'));
    expect(header).toEqual({ alg: 'ES256', kid: 'KEY1234567' });
    expect(claims).toEqual({ iss: 'TEAM123456', iat: 1_700_000_000 });
    const sigOk = verify(
      'sha256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      { key: publicKey, dsaEncoding: 'ieee-p1363' },
      Buffer.from(parts[2] ?? '', 'base64url'),
    );
    expect(sigOk).toBe(true);

    const payload = buildApnsPayload(
      {
        title: 'Approval requested',
        body: 'Allow git push?',
        href: 'cairn://tasks/t_123',
        tag: 'build_approval',
      },
      { id: 'del_1', teamId: 'team_1', required: true },
    );
    expect(payload.aps).toMatchObject({
      alert: { title: 'Approval requested', body: 'Allow git push?' },
      'content-available': 1,
      'thread-id': 'build_approval',
    });
    expect(payload.cairn).toEqual({
      href: 'cairn://tasks/t_123',
      tag: 'build_approval',
      deliveryId: 'del_1',
      teamId: 'team_1',
    });
  });

  it('loads APNs config from environment variables cleanly', () => {
    const key = makeTestApnsKey();
    expect(loadApnsConfigFromEnv({})).toBeNull();
    const cfg = loadApnsConfigFromEnv({
      CAIRN_APNS_KEY_ID: 'K1',
      CAIRN_APNS_TEAM_ID: 'T1',
      CAIRN_APNS_BUNDLE_ID: 'dev.cairn.nsh',
      CAIRN_APNS_PRIVATE_KEY: key.replaceAll('\n', '\\n'),
    });
    expect(cfg).not.toBeNull();
    expect(cfg?.privateKeyPem).toContain('BEGIN PRIVATE KEY');
  });

  it('registers, delivers, and prunes expired APNs devices through push routes and sendPushToUser', async () => {
    const s = bootServer();
    try {
      const token = 'b'.repeat(64);
      const registerRes = await req(s.app, 'POST', `/api/teams/${s.team.id}/push/apns/devices`, {
        deviceToken: token,
        environment: 'sandbox',
      });
      expect(registerRes.status).toBe(201);
      const regJson = (await registerRes.json()) as { ok: boolean; endpoint: string };
      expect(regJson.ok).toBe(true);
      expect(regJson.endpoint).toBe(`apns://sandbox/${token}`);

      const apnsConfig = {
        keyId: 'KEY1234567',
        teamId: 'TEAM123456',
        bundleId: 'dev.cairn.nsh',
        privateKeyPem: makeTestApnsKey(),
      };
      const transport = vi.fn(async () => ({ status: 200, body: '' }));
      const delivered = await sendPushToUser(
        s.db,
        {
          publicKey: 'pub',
          privateKey: 'priv',
          subject: 'mailto:test@example.com',
          webOrigin: 'https://cairn.local',
        },
        s.user.id,
        s.team.id,
        {
          title: 'Task done',
          body: 'Build succeeded',
          href: 'cairn://tasks/t_99',
          tag: 'task-done',
        },
        undefined,
        { apnsConfig, apnsTransport: transport },
      );
      expect(delivered.status).toBe('delivered');
      expect(transport).toHaveBeenCalledTimes(1);

      const expiredTransport = vi.fn(async () => ({
        status: 410,
        body: JSON.stringify({ reason: 'Unregistered' }),
      }));
      const expired = await sendPushToUser(
        s.db,
        {
          publicKey: 'pub',
          privateKey: 'priv',
          subject: 'mailto:test@example.com',
          webOrigin: 'https://cairn.local',
        },
        s.user.id,
        s.team.id,
        {
          title: 'Approval',
          body: 'Approve deploy',
          href: 'cairn://tasks/t_100',
          tag: 'build_approval',
        },
        undefined,
        { apnsConfig, apnsTransport: expiredTransport },
      );
      expect(expired.status).toBe('all-expired');

      const afterPrune = await sendPushToUser(
        s.db,
        {
          publicKey: 'pub',
          privateKey: 'priv',
          subject: 'mailto:test@example.com',
          webOrigin: 'https://cairn.local',
        },
        s.user.id,
        s.team.id,
        { title: 'Ping', body: 'Hello', href: 'cairn://chief', tag: 'ping' },
        undefined,
        { apnsConfig, apnsTransport: transport },
      );
      expect(afterPrune.status).toBe('no-subscription');

      const delRes = await req(s.app, 'DELETE', `/api/teams/${s.team.id}/push/apns/devices`, {
        deviceToken: token,
        environment: 'sandbox',
      });
      expect(delRes.status).toBe(204);
    } finally {
      s.dispose();
    }
  });

  it('classifies BadDeviceToken 400 responses from APNs as expired', async () => {
    const outcome = await sendApnsNotification({
      config: {
        keyId: 'K',
        teamId: 'T',
        bundleId: 'dev.cairn.nsh',
        privateKeyPem: makeTestApnsKey(),
      },
      environment: 'production',
      deviceToken: 'c'.repeat(64),
      msg: { title: 'T', body: 'B', href: 'cairn://chief', tag: 't' },
      transport: async () => ({ status: 400, body: JSON.stringify({ reason: 'BadDeviceToken' }) }),
    });
    expect(outcome).toBe('expired');
  });
});
