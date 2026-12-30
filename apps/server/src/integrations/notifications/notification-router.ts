import {
  awayNotificationTitle,
  isChiefConversationId,
  type Locale,
  type NotificationDelivery,
  type NotificationRecord,
  notificationPlainText,
  notificationTitleText,
  renderServerNotice,
  type ServerNotice,
  serverText,
  type UserRecord,
} from '@cairn/shared';
import { and, eq, isNull, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { type CommitEffects, runAfterCommit } from '../../db/commit-effects.js';
import { databaseIdentity } from '../../db/identity.js';
import { dueEvent, externalEffect, notification, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { isStrictNoop } from '../../lib/noop.js';
import {
  cancelPendingEffects,
  drainEffects,
  effectDedupeKey,
  effectRegistry,
  failEffect,
  recordEffect,
  retryEffect,
  runEffectRow,
} from '../../runtime/actions/external-effects.js';
import {
  pendingQuestionInThread,
  questionNoticeText,
} from '../../services/coordinator/coordinator-question-store.js';
import { canDeliverNotification } from '../../services/projects/project-visibility.js';
import type { TeamStreamHub } from '../../services/system/events.js';
import { localeOfUser } from '../../services/system/user-locale.js';
import { evaluatePresenceRouting } from '../../services/tasks/thread-presence.js';
import { imHasActiveOrigin, imSendAwayNotice } from '../im/runtime.js';
import { toNotificationRecord } from './notification-record.js';
import {
  CAIRN_DEEP_LINK_SCHEME,
  type PushMessage,
  sendPushToUser,
  type VapidKeys,
} from './push.js';

export { CAIRN_DEEP_LINK_SCHEME };

export type NotificationLinkTarget = 'web' | 'native';

export interface NotificationRoutingDeps extends CommitEffects {
  db: Db;
  hub: TeamStreamHub;
  user: UserRecord;
  vapidKeys?: VapidKeys | null;
  linkTarget?: NotificationLinkTarget;
}

const NOTIFICATION_AWAY_KIND = 'notification-away';
const vapidKeysByDb = new WeakMap<Db, VapidKeys | null>();
const clockListeners = new WeakMap<Db, () => void>();

export function registerNotificationDelivery(db: Db, vapidKeys: VapidKeys | null): void {
  if (db == null || typeof db !== 'object') return;
  const rootDb = databaseIdentity(db);
  vapidKeysByDb.set(rootDb, vapidKeys);
  ensureAwayPushEffectRegistered();
}

export function setNotificationVapidKeys(db: Db, keys: VapidKeys | null): void {
  registerNotificationDelivery(db, keys);
}

export function resolveNotificationVapidKeys(
  deps: Pick<NotificationRoutingDeps, 'db' | 'vapidKeys'>,
): VapidKeys | null {
  if (deps.vapidKeys !== undefined) return deps.vapidKeys;
  if (deps.db == null || typeof deps.db !== 'object') return null;
  return vapidKeysByDb.get(databaseIdentity(deps.db)) ?? null;
}

export function setNotificationClockListener(db: Db, listener: (() => void) | null): void {
  if (db == null || typeof db !== 'object') return;
  const root = databaseIdentity(db);
  if (listener === null) clockListeners.delete(root);
  else clockListeners.set(root, listener);
}

export function notifyNotificationClock(db: Db): void {
  if (db == null || typeof db !== 'object') return;
  clockListeners.get(databaseIdentity(db))?.();
}

export function notificationAwayEventId(notificationId: string): string {
  return `notification-away:${notificationId}`;
}

export function notificationDeepLink(entityId: string): string {
  const encoded = encodeURIComponent(entityId);
  return isChiefConversationId(entityId)
    ? `${CAIRN_DEEP_LINK_SCHEME}chief/${encoded}`
    : `${CAIRN_DEEP_LINK_SCHEME}todo/${encoded}`;
}

export function notificationHref(
  entityId: string,
  target: NotificationLinkTarget = 'native',
): string {
  if (target === 'native') return notificationDeepLink(entityId);
  return isChiefConversationId(entityId)
    ? `/app?chief=${encodeURIComponent(entityId)}`
    : `/app/todo/${encodeURIComponent(entityId)}`;
}

export function notificationBodyText(
  record: Pick<NotificationRecord, 'snippet' | 'notice' | 'entityRef'>,
  locale: Locale,
): string {
  if (record.notice !== null) return renderServerNotice(locale, record.notice);
  const snippet = record.snippet ?? '';
  return snippet === '' ? record.entityRef.title : notificationPlainText(snippet);
}

export function notificationDisplayText(
  record: NotificationRecord,
  locale: Locale,
  options?: { target?: NotificationLinkTarget },
): {
  title: string;
  body: string;
  href: string;
  deepLink: string;
} {
  const target = options?.target ?? 'native';
  const href = notificationHref(record.entityId, target);
  const deepLink = notificationDeepLink(record.entityId);
  const taskTitle =
    record.type === 'chief_message'
      ? record.entityRef.title || record.agent.name || 'Coordinator'
      : record.entityRef.title;
  const title = notificationTitleText(locale, record.type, taskTitle);
  const body =
    record.type === 'build_review' && record.notice !== null && record.entityRef.title !== ''
      ? `${record.entityRef.title} · ${notificationBodyText(record, locale)}`
      : notificationBodyText(record, locale);
  return { title, body, href, deepLink };
}

const TODO_LINK_RE = /todo:([A-Za-z0-9_-]+)/;

function awaySubject(record: NotificationRecord): string | null {
  if (record.type !== 'chief_message') return record.entityId;
  return TODO_LINK_RE.exec(record.snippet ?? '')?.[1] ?? null;
}

function awayHeadline(
  deps: NotificationRoutingDeps,
  record: NotificationRecord,
  question: ReturnType<typeof pendingQuestionInThread>,
): string {
  const subject = awaySubject(record);
  const taskTitle = subject === null ? null : todoTitle(deps, subject);
  const title = (taskTitle ?? record.entityRef.title) || record.agent.name;
  return awayNotificationTitle(
    deps.user.locale ?? 'zh',
    record.type,
    title === '' ? serverText(deps.user.locale ?? 'zh', 'notif_title_task_fallback') : title,
    question !== null,
  );
}

function todoTitle(deps: NotificationRoutingDeps, todoId: string): string | null {
  return (
    deps.db.select({ title: todo.title }).from(todo).where(eq(todo.id, todoId)).get()?.title ?? null
  );
}

function awayQuestion(
  deps: NotificationRoutingDeps,
  record: NotificationRecord,
): ReturnType<typeof pendingQuestionInThread> {
  if (record.type !== 'chief_message') return null;
  const question = pendingQuestionInThread(deps.db, record.entityId);
  if (question === null || record.snippet === null) return null;
  const rendered = (['zh', 'en'] as const).map((locale) =>
    questionNoticeText(question.questions, locale),
  );
  return rendered.includes(record.snippet) ? question : null;
}

interface AwayPushPayload {
  notificationId: string;
  userId: string;
  teamId: string;
  deliveryId: string;
  type: NotificationRecord['type'];
  entityTitle: string;
  notice: ServerNotice | null;
  snippet: string | null;
  href: string;
  tag: string;
  msg?: PushMessage;
}

function awayPushPayload(payload: unknown): AwayPushPayload | null {
  if (typeof payload !== 'object' || payload === null) return null;
  const p = payload as Partial<AwayPushPayload>;
  if (
    typeof p.notificationId !== 'string' ||
    typeof p.userId !== 'string' ||
    typeof p.teamId !== 'string' ||
    typeof p.deliveryId !== 'string'
  ) {
    return null;
  }
  if (
    typeof p.msg === 'object' &&
    p.msg !== null &&
    typeof p.msg.title === 'string' &&
    typeof p.msg.body === 'string' &&
    typeof p.msg.href === 'string' &&
    typeof p.msg.tag === 'string'
  ) {
    return {
      notificationId: p.notificationId,
      userId: p.userId,
      teamId: p.teamId,
      deliveryId: p.deliveryId,
      type: 'chief_message',
      entityTitle: '',
      notice: null,
      snippet: null,
      href: p.msg.href,
      tag: p.msg.tag,
      msg: p.msg,
    };
  }
  if (
    typeof p.type !== 'string' ||
    typeof p.entityTitle !== 'string' ||
    typeof p.href !== 'string' ||
    typeof p.tag !== 'string' ||
    (p.notice !== null && typeof p.notice !== 'object') ||
    (p.snippet !== null && typeof p.snippet !== 'string')
  ) {
    return null;
  }
  return {
    notificationId: p.notificationId,
    userId: p.userId,
    teamId: p.teamId,
    deliveryId: p.deliveryId,
    type: p.type as NotificationRecord['type'],
    entityTitle: p.entityTitle,
    notice: (p.notice ?? null) as ServerNotice | null,
    snippet: p.snippet ?? null,
    href: p.href,
    tag: p.tag,
  };
}

function awayPushMessage(p: AwayPushPayload, locale: Locale): PushMessage {
  if (p.msg !== undefined) return p.msg;
  return {
    title: notificationTitleText(locale, p.type, p.entityTitle),
    body: notificationBodyText(
      {
        snippet: p.snippet,
        notice: p.notice,
        entityRef: { title: p.entityTitle, projectId: null, seqNum: null },
      },
      locale,
    ),
    href: p.href,
    tag: p.tag,
  };
}

function ensureAwayPushEffectRegistered(): void {
  effectRegistry.set('away-push', {
    policy: 'unsafe',
    scopeGone: (d, effectRow) => {
      const p = awayPushPayload(effectRow.payload);
      if (p === null) return true;
      const row = databaseIdentity(d)
        .select({ readAt: notification.readAt, deliveryId: notification.deliveryId })
        .from(notification)
        .where(eq(notification.id, p.notificationId))
        .get();
      return (
        row === undefined ||
        row.readAt !== null ||
        row.deliveryId !== p.deliveryId ||
        !canDeliverNotification(d, p.notificationId)
      );
    },
    send: async (effectRow, db) => {
      const p = awayPushPayload(effectRow.payload);
      if (p === null) throw failEffect('away-push payload is malformed');
      const rootDb = databaseIdentity(db);
      const vapidKeys = vapidKeysByDb.get(rootDb) ?? null;
      if (vapidKeys === null) {
        throw failEffect('vapid keys not configured', false);
      }
      const outcome = await sendPushToUser(
        rootDb,
        vapidKeys,
        p.userId,
        p.teamId,
        awayPushMessage(p, localeOfUser(rootDb, p.userId)),
        { id: p.deliveryId, required: false },
        { singleDevice: true },
      );
      if (outcome.status === 'delivered') return outcome;
      if (outcome.status === 'no-subscription' || outcome.status === 'all-expired') {
        throw failEffect(`away push ${outcome.status}`, false);
      }
      throw retryEffect(`away push ${outcome.status}`);
    },
  });
}

function deleteAwayDueEvent(db: Db, notificationId: string): void {
  databaseIdentity(db)
    .delete(dueEvent)
    .where(eq(dueEvent.id, notificationAwayEventId(notificationId)))
    .run();
}

function upsertAwayDueEvent(db: Db, notificationId: string, dueAt: number): void {
  databaseIdentity(db)
    .insert(dueEvent)
    .values({
      id: notificationAwayEventId(notificationId),
      kind: NOTIFICATION_AWAY_KIND,
      dueAt,
      intervalMs: null,
      attempts: 0,
      lastError: null,
    })
    .onConflictDoUpdate({
      target: dueEvent.id,
      set: { kind: NOTIFICATION_AWAY_KIND, dueAt, intervalMs: null, attempts: 0, lastError: null },
    })
    .run();
  notifyNotificationClock(db);
}

export function cancelPendingNotificationDelivery(
  db: Db,
  notificationId: string,
  deliveryId?: string | null,
): void {
  deleteAwayDueEvent(db, notificationId);
  cancelPendingEffects(
    databaseIdentity(db),
    sql`json_extract(${externalEffect.payload}, '$.notice.notificationId') = ${notificationId}`,
  );
  if (deliveryId !== undefined && deliveryId !== null && deliveryId !== '') {
    cancelPendingEffects(
      databaseIdentity(db),
      sql`json_extract(${externalEffect.payload}, '$.deliveryId') = ${deliveryId}`,
    );
  }
}

function dispatchAwayInsideTx(
  deps: NotificationRoutingDeps,
  record: NotificationRecord,
  deliveryId: string,
  question: ReturnType<typeof pendingQuestionInThread>,
): string | null {
  if (!canDeliverNotification(deps.db, record.id)) return null;
  const locale = deps.user.locale ?? 'zh';
  const { href } = notificationDisplayText(record, locale, {
    target: deps.linkTarget ?? 'native',
  });
  const subject = awaySubject(record);
  const imResult = imSendAwayNotice(
    {
      teamId: record.teamId,
      entityId: record.entityId,
      type: record.type,
      notificationId: record.id,
      ...(subject !== null ? { subjectId: subject } : {}),
      title: awayHeadline(deps, record, question),
      body: notificationBodyText(record, locale),
      href,
      deliveryId,
      ...(question !== null ? { question } : {}),
      effects: deps,
    },
    deps.db,
  );
  if (imResult.sent) {
    return `im:${imResult.connectionId ?? 'unknown'}`;
  }
  const vapidKeys = resolveNotificationVapidKeys(deps);
  if (vapidKeys === null) return null;
  ensureAwayPushEffectRegistered();
  const rootDb = databaseIdentity(deps.db);
  vapidKeysByDb.set(rootDb, vapidKeys);
  const scopeKind = isChiefConversationId(record.entityId) ? 'chiefThread' : 'todo';
  const { row } = recordEffect(rootDb, {
    teamId: record.teamId,
    scopeKind,
    scopeId: record.entityId,
    kind: 'away-push',
    dedupeKey: effectDedupeKey('away-push', record.id, deliveryId),
    payload: {
      notificationId: record.id,
      userId: record.userId,
      teamId: record.teamId,
      deliveryId,
      type: record.type,
      entityTitle: record.entityRef.title,
      notice: record.notice,
      snippet: record.snippet,
      href,
      tag: `${record.userId}:${record.entityId}`,
    } satisfies AwayPushPayload,
  });
  runAfterCommit(deps, 'dispatchAwayPush', () => {
    void runEffectRow(rootDb, effectRegistry, row.id).catch(() => {
      process.stderr.write('away push delivery failed\n');
    });
    void drainEffects(rootDb, effectRegistry).catch(() => {
      process.stderr.write('away push drain failed\n');
    });
  });
  return 'push';
}

export function routeNotificationDelivery(
  deps: NotificationRoutingDeps,
  record: NotificationRecord,
  deliveryId: string,
  options?: { skipAwayDispatch?: boolean; isDirectUserTurn?: boolean },
): { record: NotificationRecord; delivery: NotificationDelivery } {
  const now = nowMs();
  const rootDb = databaseIdentity(deps.db);
  if (
    record.notice === null &&
    isStrictNoop(record.snippet, { isDirectUserTurn: options?.isDirectUserTurn })
  ) {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'suppressed',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  }
  const imOriginActive =
    isChiefConversationId(record.entityId) && imHasActiveOrigin(record.entityId, deps.db);
  if (imOriginActive) {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'away',
        deliveryTarget: 'im:origin',
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  }

  const decision = evaluatePresenceRouting(deps.db, deps.user.id, record.entityId, now);
  if (decision.kind === 'read') {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        readAt: now,
        deliveryId,
        deliveryStatus: 'read',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return {
      record: { ...record, readAt: now },
      delivery: { id: deliveryId, targetClientId: null },
    };
  }

  if (decision.kind === 'suppressed') {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'suppressed',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  }

  if (decision.kind === 'desktop') {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'desktop',
        deliveryTarget: `client:${decision.clientId}`,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: decision.clientId } };
  }

  if (options?.skipAwayDispatch) {
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'away',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  }

  if (decision.kind === 'pending_away') {
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'pending_away',
        deliveryTarget: null,
        deliveryDueAt: decision.dueAt,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    upsertAwayDueEvent(deps.db, record.id, decision.dueAt);
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  }

  return withTxEffects(deps, (txDeps) => {
    const target = dispatchAwayInsideTx(txDeps, record, deliveryId, awayQuestion(deps, record));
    deleteAwayDueEvent(deps.db, record.id);
    rootDb
      .update(notification)
      .set({
        deliveryId,
        deliveryStatus: 'away',
        deliveryTarget: target,
        deliveryDueAt: null,
      })
      .where(and(eq(notification.id, record.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { record, delivery: { id: deliveryId, targetClientId: null } };
  });
}

function withTxEffects<T>(
  deps: NotificationRoutingDeps,
  fn: (txDeps: NotificationRoutingDeps) => T,
): T {
  const rootDb = databaseIdentity(deps.db);
  if (deps.commitEffects !== undefined) {
    return rootDb.transaction(() => fn(deps), { behavior: 'immediate' });
  }
  const scheduled: Array<() => void> = [];
  const txDeps: NotificationRoutingDeps = {
    ...deps,
    commitEffects: {
      hubs: { hub: deps.hub },
      schedule: (_name, run) => scheduled.push(run),
      defer: undefined,
    },
  };
  const out = rootDb.transaction(() => fn(txDeps), { behavior: 'immediate' });
  for (const run of scheduled) {
    try {
      run();
    } catch (err) {
      console.error('post-commit notification effect failed', err);
    }
  }
  return out;
}

function promotePendingRowToLiveOrAway(
  deps: NotificationRoutingDeps,
  row: typeof notification.$inferSelect,
  now: number,
): { rescheduleAt: number | null } {
  if (
    row.readAt !== null ||
    row.deliveryStatus !== 'pending_away' ||
    row.deliveryId === null ||
    !canDeliverNotification(deps.db, row.id)
  ) {
    return { rescheduleAt: null };
  }
  const deliveryId = row.deliveryId;
  const record = toNotificationRecord(row);
  const decision = evaluatePresenceRouting(deps.db, row.userId, row.entityId, now);
  const rootDb = databaseIdentity(deps.db);

  if (decision.kind === 'read') {
    const res = rootDb
      .update(notification)
      .set({
        readAt: now,
        deliveryStatus: 'read',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'pending_away'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    if (res.changes > 0) {
      deleteAwayDueEvent(deps.db, row.id);
      runAfterCommit(deps, 'publishReadPromotion', () => {
        deps.hub.publishNotification(
          row.teamId,
          { ...record, readAt: now },
          { id: deliveryId, targetClientId: null },
        );
      });
    }
    return { rescheduleAt: null };
  }

  if (decision.kind === 'suppressed') {
    const res = rootDb
      .update(notification)
      .set({
        deliveryStatus: 'suppressed',
        deliveryTarget: null,
        deliveryDueAt: null,
      })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'pending_away'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    if (res.changes > 0) deleteAwayDueEvent(deps.db, row.id);
    return { rescheduleAt: null };
  }

  if (decision.kind === 'desktop') {
    const res = rootDb
      .update(notification)
      .set({
        deliveryStatus: 'desktop',
        deliveryTarget: `client:${decision.clientId}`,
        deliveryDueAt: null,
      })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'pending_away'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    if (res.changes > 0) {
      deleteAwayDueEvent(deps.db, row.id);
      runAfterCommit(deps, 'publishDesktopPromotion', () => {
        deps.hub.publishNotification(row.teamId, record, {
          id: deliveryId,
          targetClientId: decision.clientId,
        });
      });
    }
    return { rescheduleAt: null };
  }

  if (decision.kind === 'pending_away' && decision.dueAt > now) {
    rootDb
      .update(notification)
      .set({ deliveryDueAt: decision.dueAt })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'pending_away'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    return { rescheduleAt: decision.dueAt };
  }

  const question = awayQuestion(deps, record);
  const claimed = withTxEffects(deps, (txDeps) => {
    const claimRes = rootDb
      .update(notification)
      .set({
        deliveryStatus: 'away',
        deliveryDueAt: null,
      })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'pending_away'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    if (claimRes.changes === 0) return { won: false, target: null as string | null };
    const target = dispatchAwayInsideTx(txDeps, record, deliveryId, question);
    rootDb
      .update(notification)
      .set({
        deliveryTarget: target,
      })
      .where(and(eq(notification.id, row.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { won: true, target };
  });
  void claimed;
  return { rescheduleAt: null };
}

export function processNotificationAwayDue(
  deps: NotificationRoutingDeps,
  notificationId: string,
  now: number,
): { rescheduleAt: number | null } {
  const row = databaseIdentity(deps.db)
    .select()
    .from(notification)
    .where(eq(notification.id, notificationId))
    .get();
  if (row === undefined) return { rescheduleAt: null };
  return promotePendingRowToLiveOrAway(deps, row, now);
}

export function reconcilePendingAwayNotifications(
  deps: NotificationRoutingDeps,
  userId: string,
  now = nowMs(),
): void {
  const pendingRows = databaseIdentity(deps.db)
    .select()
    .from(notification)
    .where(
      and(
        eq(notification.userId, userId),
        eq(notification.deliveryStatus, 'pending_away'),
        isNull(notification.readAt),
      ),
    )
    .all();
  for (const row of pendingRows) {
    const decision = evaluatePresenceRouting(deps.db, userId, row.entityId, now);
    if (decision.kind === 'read' || decision.kind === 'suppressed' || decision.kind === 'desktop') {
      promotePendingRowToLiveOrAway(deps, row, now);
    }
  }
}

export function handleDeliveryFailed(
  deps: NotificationRoutingDeps,
  teamId: string,
  entityId: string,
  deliveryId: string,
): { handled: boolean } {
  const id = `${deps.user.id}:${entityId}`;
  const rootDb = databaseIdentity(deps.db);
  return withTxEffects(deps, (txDeps) => {
    const row = rootDb
      .select()
      .from(notification)
      .where(and(eq(notification.id, id), eq(notification.teamId, teamId)))
      .get();
    if (
      row === undefined ||
      row.readAt !== null ||
      row.deliveryStatus !== 'desktop' ||
      row.deliveryId !== deliveryId
    ) {
      return { handled: false };
    }
    const claimRes = rootDb
      .update(notification)
      .set({
        deliveryStatus: 'away',
        deliveryDueAt: null,
      })
      .where(
        and(
          eq(notification.id, row.id),
          eq(notification.deliveryStatus, 'desktop'),
          eq(notification.deliveryId, deliveryId),
          isNull(notification.readAt),
        ),
      )
      .run();
    if (claimRes.changes === 0) return { handled: false };
    const record = toNotificationRecord(row);
    const target = dispatchAwayInsideTx(txDeps, record, deliveryId, awayQuestion(deps, record));
    rootDb
      .update(notification)
      .set({
        deliveryTarget: target,
      })
      .where(and(eq(notification.id, row.id), eq(notification.deliveryId, deliveryId)))
      .run();
    return { handled: true };
  });
}
