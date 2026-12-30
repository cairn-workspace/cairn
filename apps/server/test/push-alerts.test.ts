import { eq } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import { afterEach, expect, test, vi } from 'vitest';
import * as webpush from 'web-push';

vi.mock('web-push', { spy: true });

import { pushDelivery, pushSubscription } from '../src/db/schema.js';
import type { PushMessage, VapidKeys } from '../src/integrations/notifications/push.js';
import {
  pushAlertWakeups,
  sendMustReachAlert,
  smtpAlertFallback,
  sweepPendingPushAlerts,
} from '../src/integrations/notifications/push-alerts.js';
import { openMemoryDb } from './test-db.js';

const sampleMessage: PushMessage = {
  title: 'Build failed\r\non main',
  body: 'Worker exited with code 1',
  href: '/app/tasks/1',
  tag: 'alert-1',
};

const sampleVapid: VapidKeys = {
  publicKey: 'BPubKey',
  privateKey: 'BPrivKey',
  subject: 'mailto:alerts@example.com',
  webOrigin: 'https://cairn.example',
};

afterEach(() => {
  vi.restoreAllMocks();
});

test('smtpAlertFallback validates config, derives port/TLS, and sanitizes subject', async () => {
  const transport = nodemailer.createTransport({ jsonTransport: true });
  const sendMail = vi.spyOn(transport, 'sendMail').mockResolvedValue({} as never);
  const spy = vi.spyOn(nodemailer, 'createTransport').mockReturnValue(transport);

  expect(smtpAlertFallback({ CAIRN_ALERT_EMAIL_TO: 'owner@example.com' })).toBeNull();
  expect(
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example',
    }),
  ).toBeNull();

  expect(() =>
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'https://sender%40example.com:password@mail.example',
      CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
    }),
  ).toThrow('Invalid alert SMTP configuration');

  expect(() =>
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example',
      CAIRN_ALERT_EMAIL_TO: 'not-an-email',
    }),
  ).toThrow('Invalid alert SMTP configuration');

  expect(() =>
    smtpAlertFallback({
      CAIRN_ALERT_SMTP_URL: 'smtp://plainuser:password@mail.example',
      CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
    }),
  ).toThrow('SMTP URL username must be a sender email address');

  const fallback = smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 587, secure: false }),
  );
  await fallback?.send(sampleMessage, 'alert-42');
  expect(sendMail).toHaveBeenCalledWith({
    from: 'sender@example.com',
    to: 'owner@example.com',
    subject: 'Build failed on main',
    text: 'Worker exited with code 1\nNotification: alert-42',
  });

  smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtps://sender%40example.com:password@mail.example',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 465, secure: true }),
  );

  smtpAlertFallback({
    CAIRN_ALERT_SMTP_URL: 'smtp://sender%40example.com:password@mail.example:2525',
    CAIRN_ALERT_EMAIL_TO: 'owner@example.com',
  });
  expect(spy).toHaveBeenLastCalledWith(
    expect.objectContaining({ host: 'mail.example', port: 2525, secure: false }),
  );
});

test('sendMustReachAlert settles fallback immediately when vapid is null and logs stderr only on undelivered', async () => {
  const db = openMemoryDb();
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
  const send = vi.fn().mockResolvedValue(undefined);

  const ok = await sendMustReachAlert(db, null, 'u1', 't1', sampleMessage, { send }, 'id-ok');
  expect(ok).toEqual({ push: { status: 'failed', id: 'id-ok' }, alertStatus: 'fallback-accepted' });
  expect(send).toHaveBeenCalledWith(sampleMessage, 'id-ok');
  expect(stderrSpy).not.toHaveBeenCalled();

  const noChannel = await sendMustReachAlert(db, null, 'u1', 't1', sampleMessage, null, 'id-null');
  expect(noChannel).toEqual({
    push: { status: 'failed', id: 'id-null' },
    alertStatus: 'undelivered',
  });
  expect(stderrSpy).toHaveBeenCalledWith('ALERT UNDELIVERED id-null\n');

  stderrSpy.mockClear();
  const failing = await sendMustReachAlert(
    db,
    null,
    'u1',
    't1',
    sampleMessage,
    { send: vi.fn().mockRejectedValue(new Error('smtp down')) },
    'id-err',
  );
  expect(failing).toEqual({ push: { status: 'failed', id: 'id-err' }, alertStatus: 'undelivered' });
  expect(stderrSpy).toHaveBeenCalledWith('ALERT FALLBACK FAILED id-err\n');
  expect(stderrSpy).toHaveBeenCalledWith('ALERT UNDELIVERED id-err\n');
});

test('sendMustReachAlert uses default smtpAlertFallback when fallback argument is omitted', async () => {
  const db = openMemoryDb();
  const transport = nodemailer.createTransport({ jsonTransport: true });
  const sendMail = vi.spyOn(transport, 'sendMail').mockResolvedValue({} as never);
  vi.spyOn(nodemailer, 'createTransport').mockReturnValue(transport);
  const prevUrl = process.env.CAIRN_ALERT_SMTP_URL;
  const prevTo = process.env.CAIRN_ALERT_EMAIL_TO;
  process.env.CAIRN_ALERT_SMTP_URL = 'smtp://sender%40example.com:pw@mail.example';
  process.env.CAIRN_ALERT_EMAIL_TO = 'owner@example.com';
  try {
    const res = await sendMustReachAlert(
      db,
      null,
      'u1',
      't1',
      sampleMessage,
      undefined,
      'id-default-smtp',
    );
    expect(res.alertStatus).toBe('fallback-accepted');
    expect(sendMail).toHaveBeenCalledTimes(1);
  } finally {
    if (prevUrl === undefined) delete process.env.CAIRN_ALERT_SMTP_URL;
    else process.env.CAIRN_ALERT_SMTP_URL = prevUrl;
    if (prevTo === undefined) delete process.env.CAIRN_ALERT_EMAIL_TO;
    else process.env.CAIRN_ALERT_EMAIL_TO = prevTo;
  }
});

test('sendMustReachAlert with vapid requires receipt, returns received on ack, and respects concurrent fallback', async () => {
  const db = openMemoryDb();
  db.insert(pushSubscription)
    .values({
      id: 'sub-1',
      userId: 'u1',
      teamId: 't1',
      endpoint: 'https://push.example/1',
      p256dh: 'p256dh',
      auth: 'auth',
      createdAt: 1000,
    })
    .run();

  const sendNotification = vi
    .spyOn(webpush, 'sendNotification')
    .mockImplementation(async (_sub, payload) => {
      const parsed = JSON.parse(String(payload));
      expect(parsed.requireReceipt).toBe(true);
      db.update(pushDelivery)
        .set({ receivedAt: Date.now() })
        .where(eq(pushDelivery.id, parsed.id))
        .run();
      return { statusCode: 201, headers: {}, body: '' };
    });

  const fallbackSend = vi.fn().mockResolvedValue(undefined);
  const acked = await sendMustReachAlert(
    db,
    sampleVapid,
    'u1',
    't1',
    sampleMessage,
    { send: fallbackSend },
    'id-acked',
  );
  expect(acked.push.status).toBe('delivered');
  expect(acked.alertStatus).toBe('received');
  expect(fallbackSend).not.toHaveBeenCalled();

  sendNotification.mockImplementation(async (_sub, payload) => {
    const parsed = JSON.parse(String(payload));
    db.update(pushDelivery)
      .set({ alertStatus: 'fallback-accepted' })
      .where(eq(pushDelivery.id, parsed.id))
      .run();
    return { statusCode: 201, headers: {}, body: '' };
  });
  const concurrent = await sendMustReachAlert(
    db,
    sampleVapid,
    'u1',
    't1',
    sampleMessage,
    { send: fallbackSend },
    'id-concurrent',
  );
  expect(concurrent.alertStatus).toBe('fallback-accepted');
  expect(fallbackSend).not.toHaveBeenCalled();
});

test('sendMustReachAlert breaks out of receipt wait at exact deadline and settles fallback', async () => {
  const db = openMemoryDb();
  db.insert(pushSubscription)
    .values({
      id: 'sub-2',
      userId: 'u1',
      teamId: 't1',
      endpoint: 'https://push.example/2',
      p256dh: 'p256dh',
      auth: 'auth',
      createdAt: 1000,
    })
    .run();

  const base = 1_700_000_000_000;
  let nowCalls = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => {
    nowCalls += 1;
    if (nowCalls <= 2) return base;
    return base + 600_000;
  });
  vi.spyOn(webpush, 'sendNotification').mockResolvedValue({
    statusCode: 201,
    headers: {},
    body: '',
  });
  const waitSpy = vi.spyOn(pushAlertWakeups, 'wait').mockResolvedValue(undefined);
  const fallbackSend = vi.fn().mockResolvedValue(undefined);

  const res = await sendMustReachAlert(
    db,
    sampleVapid,
    'u1',
    't1',
    sampleMessage,
    { send: fallbackSend },
    'id-deadline',
  );
  expect(res.alertStatus).toBe('fallback-accepted');
  expect(waitSpy).not.toHaveBeenCalled();
  expect(fallbackSend).toHaveBeenCalledWith(sampleMessage, 'id-deadline');
});

test('settleFallback times out at exact waitDeadline boundary when another worker holds claim', async () => {
  const db = openMemoryDb();
  const base = 1_700_000_000_000;
  db.insert(pushSubscription)
    .values({
      id: 'sub-3',
      userId: 'u1',
      teamId: 't1',
      endpoint: 'https://push.example/3',
      p256dh: 'p256dh',
      auth: 'auth',
      createdAt: 1000,
    })
    .run();

  vi.spyOn(webpush, 'sendNotification').mockImplementation(async () => {
    db.update(pushDelivery)
      .set({ alertStatus: 'sending', fallbackClaimedAt: base })
      .where(eq(pushDelivery.id, 'id-claim-timeout'))
      .run();
    throw new webpush.WebPushError('fail', 500, {}, '', 'https://push.example/3');
  });

  let nowCalls = 0;
  vi.spyOn(Date, 'now').mockImplementation(() => {
    nowCalls += 1;
    if (nowCalls <= 4) return base;
    return base + 30_000;
  });
  const waitSpy = vi.spyOn(pushAlertWakeups, 'wait').mockResolvedValue(undefined);
  const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true);

  const res = await sendMustReachAlert(
    db,
    sampleVapid,
    'u1',
    't1',
    sampleMessage,
    { send: vi.fn().mockResolvedValue(undefined) },
    'id-claim-timeout',
  );
  expect(res.alertStatus).toBe('undelivered');
  expect(waitSpy).not.toHaveBeenCalled();
  expect(stderrSpy).toHaveBeenCalledWith(
    'ALERT UNDELIVERED id-claim-timeout: fallback claim wait timed out\n',
  );
});

test('sweepPendingPushAlerts marks received, skips fresh pending, settles expired pending, and reclaims stale sending at exact boundary', async () => {
  const db = openMemoryDb();
  const now = 1_700_001_000_000;

  db.insert(pushDelivery)
    .values([
      {
        id: 'sw-received',
        userId: 'u1',
        teamId: 't1',
        message: sampleMessage,
        createdAt: now - 10_000,
        receivedAt: now - 5_000,
        alertStatus: 'pending',
      },
      {
        id: 'sw-fresh-pending',
        userId: 'u1',
        teamId: 't1',
        message: sampleMessage,
        createdAt: now - 10_000,
        receivedAt: null,
        alertStatus: 'pending',
      },
      {
        id: 'sw-expired-pending',
        userId: 'u1',
        teamId: 't1',
        message: sampleMessage,
        createdAt: now - 600_000,
        receivedAt: null,
        alertStatus: 'pending',
      },
      {
        id: 'sw-stale-exact',
        userId: 'u1',
        teamId: 't1',
        message: sampleMessage,
        createdAt: now - 100_000,
        receivedAt: null,
        fallbackClaimedAt: now - 35_000,
        alertStatus: 'sending',
      },
      {
        id: 'sw-sending-fresh',
        userId: 'u1',
        teamId: 't1',
        message: sampleMessage,
        createdAt: now - 100_000,
        receivedAt: null,
        fallbackClaimedAt: now - 34_999,
        alertStatus: 'sending',
      },
      {
        id: 'sw-null-msg',
        userId: 'u1',
        teamId: 't1',
        message: null,
        createdAt: now - 700_000,
        receivedAt: null,
        alertStatus: 'pending',
      },
    ])
    .run();

  const sentIds: string[] = [];
  const sentHrefs = new Map<string, string>();
  await sweepPendingPushAlerts(
    db,
    {
      send: async (msg, id) => {
        sentIds.push(id);
        sentHrefs.set(id, msg.href);
      },
    },
    now,
  );

  const statusOf = (id: string) =>
    db.select().from(pushDelivery).where(eq(pushDelivery.id, id)).get()?.alertStatus;

  expect(statusOf('sw-received')).toBe('received');
  expect(statusOf('sw-fresh-pending')).toBe('pending');
  expect(statusOf('sw-expired-pending')).toBe('fallback-accepted');
  expect(statusOf('sw-stale-exact')).toBe('fallback-accepted');
  expect(statusOf('sw-sending-fresh')).toBe('sending');
  expect(statusOf('sw-null-msg')).toBe('fallback-accepted');
  expect(sentIds.sort()).toEqual(['sw-expired-pending', 'sw-null-msg', 'sw-stale-exact']);
  expect(sentHrefs.get('sw-null-msg')).toBe('cairn://chief');
});
