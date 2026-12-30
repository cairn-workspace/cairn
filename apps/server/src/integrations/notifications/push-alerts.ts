import { and, eq, or, sql } from 'drizzle-orm';
import nodemailer from 'nodemailer';
import type { Db } from '../../db/client.js';
import { pushDelivery } from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { KeyedWakeup } from '../../lib/wait-signal.js';
import {
  CAIRN_NATIVE_HOME_LINK,
  type PushMessage,
  type PushOutcome,
  sendPushToUser,
  type VapidKeys,
} from './push.js';

export const pushAlertWakeups = new KeyedWakeup();

const fallbackSendTimeoutMs = 30_000;
const fallbackRecoveryMarginMs = 5_000;

export interface AlertFallback {
  send(message: PushMessage, id: string): Promise<void>;
}

export function smtpAlertFallback(env: NodeJS.ProcessEnv = process.env): AlertFallback | null {
  const address = env.CAIRN_ALERT_EMAIL_TO;
  const rawUrl = env.CAIRN_ALERT_SMTP_URL;
  if (!address || !rawUrl) return null;
  const url = new URL(rawUrl);
  if (!['smtp:', 'smtps:'].includes(url.protocol) || !/^[^\s<>@]+@[^\s<>@]+$/.test(address))
    throw new Error('Invalid alert SMTP configuration');
  const from = decodeURIComponent(url.username);
  if (!/^[^\s<>@]+@[^\s<>@]+$/.test(from))
    throw new Error('SMTP URL username must be a sender email address');
  const transporter = nodemailer.createTransport({
    host: url.hostname,
    port: url.port ? Number(url.port) : url.protocol === 'smtps:' ? 465 : 587,
    secure: url.protocol === 'smtps:',
    auth: {
      user: from,
      pass: decodeURIComponent(url.password),
    },
    connectionTimeout: fallbackSendTimeoutMs,
    greetingTimeout: fallbackSendTimeoutMs,
    socketTimeout: fallbackSendTimeoutMs,
  });
  return {
    async send(message, id) {
      await transporter.sendMail({
        from,
        to: address,
        subject: message.title.replace(/[\r\n]+/g, ' '),
        text: `${message.body}\nNotification: ${id}`,
      });
    },
  };
}

type AlertStatus = 'received' | 'fallback-accepted' | 'undelivered';

function staleFallbackClaim(now: number) {
  return and(
    eq(pushDelivery.alertStatus, 'sending'),
    sql`coalesce(${pushDelivery.fallbackClaimedAt}, ${pushDelivery.createdAt}) <= ${now - fallbackSendTimeoutMs - fallbackRecoveryMarginMs}`,
  );
}

const fallbackInFlight = new WeakMap<Db, Map<string, Promise<AlertStatus>>>();

async function settleFallback(
  db: Db,
  id: string,
  message: PushMessage,
  fallback?: AlertFallback | null,
  recoveryNow?: number,
): Promise<AlertStatus> {
  let running = fallbackInFlight.get(db);
  if (!running) {
    running = new Map();
    fallbackInFlight.set(db, running);
  }
  const existing = running.get(id);
  if (existing) return existing;
  const pending = (async () => {
    const waitDeadline = Date.now() + fallbackSendTimeoutMs;
    let claimedAt: number;
    for (;;) {
      const row = db.select().from(pushDelivery).where(eq(pushDelivery.id, id)).get();
      if (!row) throw new Error(`Missing push alert ${id}`);
      if (
        row.alertStatus === 'received' ||
        row.alertStatus === 'fallback-accepted' ||
        row.alertStatus === 'undelivered'
      )
        return row.alertStatus;
      claimedAt = Date.now();
      const claimed = db
        .update(pushDelivery)
        .set({ alertStatus: 'sending', fallbackClaimedAt: claimedAt })
        .where(
          and(
            eq(pushDelivery.id, id),
            or(
              eq(pushDelivery.alertStatus, 'pending'),
              staleFallbackClaim(recoveryNow ?? claimedAt),
            ),
          ),
        )
        .returning({ id: pushDelivery.id })
        .get();
      if (claimed) break;
      const remaining = waitDeadline - Date.now();
      if (remaining <= 0) {
        process.stderr.write(`ALERT UNDELIVERED ${id}: fallback claim wait timed out\n`);
        return 'undelivered';
      }
      const staleAt =
        (row.fallbackClaimedAt ?? row.createdAt) + fallbackSendTimeoutMs + fallbackRecoveryMarginMs;
      await pushAlertWakeups.wait(id, Math.min(remaining, Math.max(1, staleAt - Date.now())));
    }
    let alertStatus: 'fallback-accepted' | 'undelivered' = 'undelivered';
    try {
      const channel = fallback === undefined ? smtpAlertFallback() : fallback;
      if (channel !== null) {
        await channel.send(message, id);
        alertStatus = 'fallback-accepted';
      }
    } catch {
      process.stderr.write(`ALERT FALLBACK FAILED ${id}\n`);
    }
    db.update(pushDelivery)
      .set({ alertStatus })
      .where(
        and(
          eq(pushDelivery.id, id),
          eq(pushDelivery.alertStatus, 'sending'),
          eq(pushDelivery.fallbackClaimedAt, claimedAt),
        ),
      )
      .run();
    pushAlertWakeups.notify(id);
    if (alertStatus === 'undelivered') process.stderr.write(`ALERT UNDELIVERED ${id}\n`);
    return alertStatus;
  })();
  running.set(id, pending);
  try {
    return await pending;
  } finally {
    running.delete(id);
  }
}

export async function sweepPendingPushAlerts(
  db: Db,
  fallback?: AlertFallback | null,
  now = Date.now(),
): Promise<void> {
  const rows = db
    .select()
    .from(pushDelivery)
    .where(or(eq(pushDelivery.alertStatus, 'pending'), staleFallbackClaim(now)))
    .all();
  for (const snapshot of rows) {
    const row = db.select().from(pushDelivery).where(eq(pushDelivery.id, snapshot.id)).get();
    if (row?.alertStatus !== 'pending' && row?.alertStatus !== 'sending') continue;
    const deadline = row.createdAt + 600_000;
    if (row.alertStatus === 'pending' && row.receivedAt !== null && row.receivedAt <= deadline) {
      db.update(pushDelivery)
        .set({ alertStatus: 'received' })
        .where(and(eq(pushDelivery.id, row.id), eq(pushDelivery.alertStatus, 'pending')))
        .run();
      pushAlertWakeups.notify(row.id);
    } else if (row.alertStatus === 'sending' || deadline <= now) {
      await settleFallback(
        db,
        row.id,
        row.message ?? {
          title: 'Alert recovery',
          body: 'Pending alert recovered after restart',
          href: CAIRN_NATIVE_HOME_LINK,
          tag: row.id,
        },
        fallback,
        now,
      );
    }
  }
}

export async function sendMustReachAlert(
  db: Db,
  vapid: VapidKeys | null,
  userId: string,
  teamId: string,
  message: PushMessage,
  fallback?: AlertFallback | null,
  id = newRecordId(),
): Promise<{ push: PushOutcome; alertStatus: 'received' | 'fallback-accepted' | 'undelivered' }> {
  const deadline = Date.now() + 600_000;
  let push: PushOutcome;
  if (vapid === null) {
    db.insert(pushDelivery)
      .values({ id, userId, teamId, message, createdAt: nowMs(), alertStatus: 'pending' })
      .run();
    push = { status: 'failed', id };
  } else {
    push = await sendPushToUser(db, vapid, userId, teamId, message, { id, required: true });
  }
  db.update(pushDelivery).set({ pushStatus: push.status }).where(eq(pushDelivery.id, id)).run();
  if (push.status === 'delivered') {
    for (;;) {
      const row = db.select().from(pushDelivery).where(eq(pushDelivery.id, id)).get();
      if (row?.alertStatus === 'fallback-accepted' || row?.alertStatus === 'undelivered')
        return { push, alertStatus: row.alertStatus };
      if (row?.receivedAt !== null && row?.receivedAt !== undefined && row.receivedAt <= deadline) {
        const received = db
          .update(pushDelivery)
          .set({ alertStatus: 'received' })
          .where(and(eq(pushDelivery.id, id), eq(pushDelivery.alertStatus, 'pending')))
          .returning({ id: pushDelivery.id })
          .get();
        if (received) return { push, alertStatus: 'received' };
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await pushAlertWakeups.wait(id, remaining);
    }
  }
  return { push, alertStatus: await settleFallback(db, id, message, fallback) };
}
