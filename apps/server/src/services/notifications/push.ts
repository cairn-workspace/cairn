import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';
import { dirname, resolve } from 'node:path';
import { SITE_URL, serverText } from '@cairn/shared';
import { fchmodPosixSync } from '@cairn/shared/posix-fs';
import { and, asc, desc, eq, inArray } from 'drizzle-orm';
import * as webpush from 'web-push';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import {
  externalEffect,
  project,
  pushDelivery,
  pushDigestItem,
  pushSubscription,
  todo,
  user,
} from '../../db/schema.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { safeDecodeURIComponent } from '../../lib/safe-uri.js';
import {
  cancelPendingEffects,
  drainEffects,
  effectDedupeKey,
  effectRegistry,
  failEffect,
  recordEffect,
  retryEffect,
  runEffectRow,
} from '../actions/external-effects.js';
import { isViewingThread } from '../tasks/thread-presence.js';
import {
  type ApnsConfig,
  type ApnsTransport,
  loadApnsConfigFromEnv,
  parseApnsEndpoint,
  sendApnsNotification,
} from './apns.js';

export const CAIRN_DEEP_LINK_SCHEME = 'cairn://';
export const CAIRN_NATIVE_HOME_LINK = `${CAIRN_DEEP_LINK_SCHEME}chief`;

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
  subject: string;
  webOrigin: string;
}

export type PushOutcome =
  | { status: 'delivered'; count: number; failedCount: number; id: string }
  | { status: 'no-subscription' | 'all-expired' | 'failed' | 'unknown'; id: string };

export interface PushMessage {
  title: string;
  body: string;
  href: string;
  tag: string;
}

const TTL = 60 * 60;
const GONE_STATUSES = new Set([404, 410]);

export const DEFAULT_MOBILE_PUSH_MODE = 'needs-input' as const;
export const MOBILE_PUSH_NEEDS_INPUT_TYPES = [
  'build_question',
  'build_approval',
  'build_review',
  'needs_input',
  'chief_question',
] as const;

export function shouldDeliverMobilePush(params: {
  type: string;
  pushMode?: 'needs-input' | 'all' | 'off';
}): boolean {
  const mode = params.pushMode ?? DEFAULT_MOBILE_PUSH_MODE;
  if (mode === 'off') return false;
  if (mode === 'all') return true;
  return (MOBILE_PUSH_NEEDS_INPUT_TYPES as readonly string[]).includes(params.type);
}

export function loadOrCreateVapidKeys(
  keysPath: string,
  subject = SITE_URL,
  webOrigin = 'https://cairn.local',
): VapidKeys {
  const directory = dirname(resolve(keysPath));
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const directoryStat = lstatSync(directory);
  if (!directoryStat.isDirectory()) throw new Error('vapid keys parent is not a directory');
  const directoryDescriptor = openSync(
    directory,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    const openedDirectoryStat = fstatSync(directoryDescriptor);
    if (!openedDirectoryStat.isDirectory()) throw new Error('vapid keys parent is not a directory');
    fchmodPosixSync(directoryDescriptor, 0o700);
    let fileDescriptor: number;
    try {
      fileDescriptor = openSync(
        keysPath,
        constants.O_RDWR | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      );
      const keys = webpush.generateVAPIDKeys();
      const contents = Buffer.from(`${JSON.stringify(keys)}\n`);
      writeSync(fileDescriptor, contents, 0, contents.length, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      fileDescriptor = openSync(keysPath, constants.O_RDONLY | constants.O_NOFOLLOW);
    }
    try {
      const fileStat = fstatSync(fileDescriptor);
      if (!fileStat.isFile() || fileStat.nlink !== 1) {
        throw new Error('vapid keys file is not a safe regular file');
      }
      fchmodPosixSync(fileDescriptor, 0o600);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(fileDescriptor, 'utf8'));
      } catch {
        throw new Error('vapid keys file malformed');
      }
      if (
        typeof parsed !== 'object' ||
        parsed === null ||
        typeof (parsed as { publicKey?: unknown }).publicKey !== 'string' ||
        typeof (parsed as { privateKey?: unknown }).privateKey !== 'string'
      ) {
        throw new Error('vapid keys file malformed');
      }
      const keys = parsed as { publicKey: string; privateKey: string };
      return { ...keys, subject, webOrigin };
    } finally {
      closeSync(fileDescriptor);
    }
  } finally {
    closeSync(directoryDescriptor);
  }
}

export function buildPushPayload(
  origin: string,
  msg: PushMessage,
  receipt?: { id: string; teamId: string; required: boolean },
): string {
  return JSON.stringify({
    web_push: 8030,
    ...(receipt === undefined
      ? {}
      : {
          mutable: true,
          id: receipt.id,
          receiptUrl: `/api/teams/${encodeURIComponent(receipt.teamId)}/push/receipts`,
          requireReceipt: receipt.required,
        }),
    notification: {
      title: msg.title.slice(0, 200),
      body: msg.body,
      navigate: /^[a-z][a-z0-9+.-]*:\/\//i.test(msg.href) ? msg.href : `${origin}${msg.href}`,
      icon: `${origin}/icon-192.png`,
      tag: msg.tag,
    },
  });
}

export async function sendPushToUser(
  db: Db,
  vapid: VapidKeys,
  userId: string,
  teamId: string,
  msg: PushMessage,
  delivery = { id: newRecordId(), required: false },
  options?: {
    singleDevice?: boolean;
    apnsConfig?: ApnsConfig | null;
    apnsTransport?: ApnsTransport;
  },
): Promise<PushOutcome> {
  const id = delivery.id;
  if (delivery.required)
    db.insert(pushDelivery)
      .values({
        id,
        userId,
        teamId,
        createdAt: nowMs(),
        alertStatus: 'pending',
        message: msg,
      })
      .run();
  const single = options?.singleDevice === true;
  const allRows = db
    .select()
    .from(pushSubscription)
    .where(and(eq(pushSubscription.userId, userId), eq(pushSubscription.teamId, teamId)))
    .orderBy(desc(pushSubscription.createdAt), asc(pushSubscription.id))
    .all();
  if (allRows.length === 0) return { status: 'no-subscription', id };

  const deliverWebPushRow = async (row: typeof pushSubscription.$inferSelect) => {
    const apnsTarget = parseApnsEndpoint(row.endpoint);
    if (apnsTarget !== null) {
      const apnsConfig =
        options?.apnsConfig !== undefined ? options.apnsConfig : loadApnsConfigFromEnv();
      if (apnsConfig === null) return 'failed' as const;
      const apnsOutcome = await sendApnsNotification({
        config: apnsConfig,
        environment: apnsTarget.environment,
        deviceToken: apnsTarget.deviceToken,
        msg,
        delivery: delivery.required ? { id, teamId, required: true } : undefined,
        transport: options?.apnsTransport,
      });
      if (apnsOutcome === 'expired') {
        db.delete(pushSubscription)
          .where(
            and(
              eq(pushSubscription.endpoint, row.endpoint),
              eq(pushSubscription.userId, userId),
              eq(pushSubscription.teamId, teamId),
            ),
          )
          .run();
      }
      return apnsOutcome;
    }
    let providerDeadline: ReturnType<typeof setTimeout> | undefined;
    let timedOut = false;
    try {
      await Promise.race([
        webpush.sendNotification(
          {
            endpoint: row.endpoint,
            keys: { p256dh: row.p256dh, auth: row.auth },
            expirationTime: null,
          },
          buildPushPayload(
            vapid.webOrigin,
            msg,
            delivery.required ? { id, teamId, required: true } : undefined,
          ),
          { timeout: 10_000, TTL, vapidDetails: vapid },
        ),
        new Promise<never>((_resolve, reject) => {
          providerDeadline = setTimeout(() => {
            timedOut = true;
            reject(new Error('web push provider deadline exceeded'));
          }, 10_000);
        }),
      ]);
      return 'accepted' as const;
    } catch (err) {
      if (err instanceof webpush.WebPushError && GONE_STATUSES.has(err.statusCode)) {
        db.delete(pushSubscription)
          .where(
            and(
              eq(pushSubscription.endpoint, row.endpoint),
              eq(pushSubscription.userId, userId),
              eq(pushSubscription.teamId, teamId),
            ),
          )
          .run();
        return 'expired' as const;
      }
      process.stderr.write('web push delivery failed\n');
      return timedOut || (delivery.required && !(err instanceof webpush.WebPushError))
        ? ('unknown' as const)
        : ('failed' as const);
    } finally {
      if (providerDeadline !== undefined) clearTimeout(providerDeadline);
    }
  };

  if (single) {
    let failedCount = 0;
    let unknownSeen = false;
    let allExpired = true;
    for (const row of allRows) {
      const outcome = await deliverWebPushRow(row);
      if (outcome === 'accepted') return { status: 'delivered', count: 1, failedCount, id };
      if (outcome === 'expired') continue;
      allExpired = false;
      failedCount += 1;
      if (outcome === 'unknown') unknownSeen = true;
    }
    if (delivery.required && unknownSeen) return { status: 'unknown', id };
    if (allExpired) return { status: 'all-expired', id };
    return { status: 'failed', id };
  }

  const results = await Promise.allSettled(allRows.map((row) => deliverWebPushRow(row)));
  const count = results.filter(
    (result) => result.status === 'fulfilled' && result.value === 'accepted',
  ).length;
  const failedCount = results.filter(
    (result) =>
      result.status === 'rejected' || result.value === 'failed' || result.value === 'unknown',
  ).length;
  if (
    delivery.required &&
    results.some((result) => result.status === 'fulfilled' && result.value === 'unknown')
  )
    return { status: 'unknown', id };
  if (count > 0) return { status: 'delivered', count, failedCount, id };
  if (results.every((result) => result.status === 'fulfilled' && result.value === 'expired'))
    return { status: 'all-expired', id };
  return { status: 'failed', id };
}

function todoIdFromPushHref(href: string): string | null | undefined {
  const webMatch = /^\/app\/todo\/([^/?#]+)/.exec(href);
  if (webMatch?.[1] !== undefined) return safeDecodeURIComponent(webMatch[1]);
  const nativeMatch = /^cairn:\/\/todo\/([^/?#]+)/i.exec(href);
  if (nativeMatch?.[1] !== undefined) return safeDecodeURIComponent(nativeMatch[1]);
  const nativeQuery = /^cairn:\/\/todo\?(?:.*&)?id=([^&#]+)/i.exec(href);
  if (nativeQuery?.[1] !== undefined) return safeDecodeURIComponent(nativeQuery[1]);
  return undefined;
}

export function isSilencedTodoPush(db: Db, teamId: string, href: string): boolean {
  const todoId = todoIdFromPushHref(href);
  if (todoId === undefined) return false;
  if (todoId === null) return true;
  const row = db
    .select({ todoArchivedAt: todo.archivedAt, projectArchivedAt: project.archivedAt })
    .from(todo)
    .innerJoin(project, eq(project.id, todo.projectId))
    .where(and(eq(todo.id, todoId), eq(todo.teamId, teamId)))
    .get();
  return row?.todoArchivedAt != null || row?.projectArchivedAt != null;
}

export function retireTodoPushState(db: Db, teamId: string, todoIds: readonly string[]): void {
  if (todoIds.length === 0) return;
  const idSet = new Set(todoIds);
  const digestRows = db
    .select({ id: pushDigestItem.id, href: pushDigestItem.href })
    .from(pushDigestItem)
    .where(eq(pushDigestItem.teamId, teamId))
    .all();
  const digestIdsToDelete = digestRows
    .filter((item) => {
      const scope = pushScopeOf(item.href);
      return scope?.kind === 'todo' && idSet.has(scope.id);
    })
    .map((item) => item.id);
  if (digestIdsToDelete.length > 0) {
    db.delete(pushDigestItem).where(inArray(pushDigestItem.id, digestIdsToDelete)).run();
  }
  cancelPendingEffects(
    db,
    and(
      eq(externalEffect.teamId, teamId),
      eq(externalEffect.kind, 'web-push'),
      eq(externalEffect.scopeKind, 'todo'),
      inArray(externalEffect.scopeId, [...todoIds]),
    ),
  );
}

interface WebPushPayload {
  userId: string;
  teamId: string;
  msg: PushMessage;
  deliveryId?: string;
}

function webPushPayload(payload: unknown): WebPushPayload | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Partial<WebPushPayload>;
  if (typeof p.userId !== 'string' || typeof p.teamId !== 'string') return null;
  const msg = p.msg;
  if (
    typeof msg !== 'object' ||
    msg === null ||
    typeof msg.title !== 'string' ||
    typeof msg.body !== 'string' ||
    typeof msg.href !== 'string' ||
    typeof msg.tag !== 'string'
  )
    return null;
  return { userId: p.userId, teamId: p.teamId, msg, deliveryId: p.deliveryId };
}

function pushScopeOf(href: string): { kind: 'todo' | 'chiefThread'; id: string } | null {
  const todoId = todoIdFromPushHref(href);
  if (todoId !== undefined) {
    return todoId === null ? null : { kind: 'todo', id: todoId };
  }
  const nativeChief = /^cairn:\/\/(?:chief|coordinator)\/([^/?#]+)/i.exec(href);
  if (nativeChief?.[1] !== undefined) {
    const id = safeDecodeURIComponent(nativeChief[1]);
    return id === null ? null : { kind: 'chiefThread', id };
  }
  const nativeChiefQuery = /^cairn:\/\/(?:chief|coordinator)\?(?:.*&)?id=([^&#]+)/i.exec(href);
  if (nativeChiefQuery?.[1] !== undefined) {
    const id = safeDecodeURIComponent(nativeChiefQuery[1]);
    return id === null ? null : { kind: 'chiefThread', id };
  }
  const chiefMatch = /[?&]chief=([^&#]+)/.exec(href);
  if (chiefMatch?.[1] !== undefined) {
    const id = safeDecodeURIComponent(chiefMatch[1]);
    return id === null ? null : { kind: 'chiefThread', id };
  }
  return null;
}

export function pushToUserSafely(
  db: Db,
  vapid: VapidKeys | null,
  userId: string,
  teamId: string,
  msg: PushMessage,
  deliveryId?: string,
  effects: CommitEffects = {},
): void {
  if (
    vapid === null ||
    isSilencedTodoPush(db, teamId, msg.href) ||
    isViewingThread(db, userId, teamId, msg.href)
  )
    return;
  const keys = vapid;
  effectRegistry.set('web-push', {
    policy: 'replay-safe',
    scopeGone: (d, row) => {
      const p = webPushPayload(row.payload);
      return p !== null && isSilencedTodoPush(d, p.teamId, p.msg.href);
    },
    send: async (row) => {
      const p = webPushPayload(row.payload);
      if (p === null) throw failEffect('web-push payload is malformed');
      const outcome = await sendPushToUser(db, keys, p.userId, p.teamId, p.msg, {
        id: p.deliveryId ?? p.msg.tag,
        required: false,
      });
      if (outcome.status === 'delivered') return outcome;
      if (outcome.status === 'no-subscription' || outcome.status === 'all-expired')
        throw failEffect(`web push ${outcome.status}`, false);
      throw retryEffect(`web push ${outcome.status}`);
    },
  });
  const scope = pushScopeOf(msg.href) ?? { kind: 'team' as const, id: teamId };
  const { row } = recordEffect(db, {
    teamId,
    scopeKind: scope.kind,
    scopeId: scope.id,
    kind: 'web-push',
    dedupeKey: effectDedupeKey('web-push', userId, msg.tag),
    payload: { userId, teamId, msg, deliveryId },
  });
  runAfterCommit(effects, 'dispatchPush', () => {
    void runEffectRow(db, effectRegistry, row.id).catch(() => {
      process.stderr.write('web push delivery failed\n');
    });
    void drainEffects(db, effectRegistry).catch(() => {
      process.stderr.write('web push delivery failed\n');
    });
  });
}

export function queuePushDigest(db: Db, userId: string, teamId: string, msg: PushMessage): void {
  if (isSilencedTodoPush(db, teamId, msg.href)) return;
  db.insert(pushDigestItem)
    .values({
      id: newRecordId(),
      userId,
      teamId,
      title: msg.title,
      body: msg.body,
      href: msg.href,
      createdAt: nowMs(),
    })
    .run();
}

export function buildDigestBody(items: readonly { title: string; body: string }[]): string {
  return items.map((item) => `${item.title}: ${item.body}`).join('\n');
}

export function digestSlotDueAt(now: number, hhmm: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hhmm);
  if (match === null) return null;
  const local = new Date(now);
  local.setHours(Number(match[1]), Number(match[2]), 0, 0);
  const at = local.getTime();
  return at <= now ? at : null;
}

export function digestSlotsDue(
  now: number,
  times: readonly string[],
  lastRunAt: ReadonlyMap<string, number>,
): string[] {
  return times.filter((slot) => {
    const at = digestSlotDueAt(now, slot);
    return at !== null && (lastRunAt.get(slot) ?? 0) < at;
  });
}

export async function sweepPushDigest(db: Db, vapid: VapidKeys | null): Promise<void> {
  if (vapid === null) return;
  const groups = db
    .select({ userId: pushDigestItem.userId, teamId: pushDigestItem.teamId })
    .from(pushDigestItem)
    .groupBy(pushDigestItem.userId, pushDigestItem.teamId)
    .all();
  for (const group of groups) {
    const queued = db
      .select()
      .from(pushDigestItem)
      .where(and(eq(pushDigestItem.userId, group.userId), eq(pushDigestItem.teamId, group.teamId)))
      .all();
    const items = queued.filter((item) => {
      if (!isSilencedTodoPush(db, group.teamId, item.href)) return true;
      db.delete(pushDigestItem).where(eq(pushDigestItem.id, item.id)).run();
      return false;
    });
    if (items.length === 0) continue;
    const locale =
      db.select({ locale: user.locale }).from(user).where(eq(user.id, group.userId)).get()
        ?.locale ?? 'zh';
    const delivered = await sendPushToUser(db, vapid, group.userId, group.teamId, {
      title: serverText(locale, 'push_daily_brief'),
      body: buildDigestBody(items).slice(0, 800),
      href: CAIRN_NATIVE_HOME_LINK,
      tag: `${group.userId}:digest`,
    });
    if (
      delivered.status !== 'failed' &&
      delivered.status !== 'unknown' &&
      (delivered.status !== 'delivered' || delivered.failedCount === 0)
    ) {
      for (const item of items) {
        db.delete(pushDigestItem).where(eq(pushDigestItem.id, item.id)).run();
      }
    }
  }
}
