import { CAIRN_HEADERS, isChiefSideThreadId } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefThread, project, schedule, todo } from '../../db/schema.js';
import { sha256Hex } from '../../lib/crypto.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { webhookTokenMatches } from '../../lib/webhook-token.js';
import { projectOfTodo } from '../../services/projects/git.js';
import type { TeamStreamHub } from '../../system/events.js';
import {
  automationTriggerKey,
  evaluateAutomationIngress,
  recordAutomationDuplicate,
} from './automation-pipeline.js';
import { clearScheduleDueEvent, notifyScheduleClock } from './schedules.js';

export interface ScheduleWebhookDeps {
  db: Db;
  hub: TeamStreamHub;
}

export type ScheduleWebhookResult =
  | { result: 'fired' | 'duplicate' | 'ignored'; deliveryId: string }
  | { result: 'unknown'; deliveryId: null };

const DELIVERY_HISTORY_LIMIT = 50;
const MAX_WEBHOOK_PAYLOAD_BYTES = 8_192;
const WEBHOOK_PAYLOAD_TRUNCATED_SUFFIX = '\n...[truncated]';

function truncateUtf8Bytes(value: string, maxBytes: number): string {
  const buf = Buffer.from(value, 'utf8');
  if (buf.byteLength <= maxBytes) return value;
  const suffixBytes = Buffer.byteLength(WEBHOOK_PAYLOAD_TRUNCATED_SUFFIX, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  let end = budget;
  while (end > 0 && end < buf.length && ((buf[end] ?? 0) & 0xc0) === 0x80) {
    end -= 1;
  }
  return `${buf.subarray(0, end).toString('utf8')}${WEBHOOK_PAYLOAD_TRUNCATED_SUFFIX}`;
}

export function formatWebhookPayload(payload: unknown): string | null {
  if (payload === undefined || payload === null) return null;
  let serialized: string;
  if (typeof payload === 'string') {
    serialized = payload;
  } else if (typeof payload === 'object') {
    try {
      const json = JSON.stringify(payload);
      if (json === undefined) return null;
      serialized = json;
    } catch {
      serialized = String(payload);
    }
  } else {
    serialized = String(payload);
  }
  if (serialized === '') return null;
  return truncateUtf8Bytes(serialized, MAX_WEBHOOK_PAYLOAD_BYTES);
}

function objectValue(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function fireScheduleWebhook(
  deps: ScheduleWebhookDeps,
  token: string,
  deliveryIdHeader: string | undefined,
  input: { payload?: unknown; headers?: Record<string, string>; parseError?: boolean } = {},
): ScheduleWebhookResult {
  const row = deps.db
    .select()
    .from(schedule)
    .where(eq(schedule.webhookTokenHash, sha256Hex(token)))
    .get();
  if (
    row === undefined ||
    row.webhookTokenHash === null ||
    !webhookTokenMatches(row.webhookTokenHash, token)
  ) {
    return { result: 'unknown', deliveryId: null };
  }
  const deliveryId =
    deliveryIdHeader !== undefined && deliveryIdHeader !== '' ? deliveryIdHeader : newRecordId();
  let targetActive = false;
  if (row.chiefThreadId !== null) {
    const threadRow = deps.db
      .select()
      .from(chiefThread)
      .where(eq(chiefThread.id, row.chiefThreadId))
      .get();
    const projectRow =
      threadRow?.projectId != null
        ? deps.db.select().from(project).where(eq(project.id, threadRow.projectId)).get()
        : undefined;
    targetActive =
      threadRow !== undefined &&
      !isChiefSideThreadId(threadRow.id) &&
      threadRow.teamId === row.teamId &&
      threadRow.archivedAt === null &&
      (threadRow.projectId === null ||
        (projectRow !== undefined &&
          projectRow.teamId === row.teamId &&
          projectRow.archivedAt === null));
  } else if (row.todoId !== null) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, row.todoId)).get();
    const projectRow = todoRow !== undefined ? projectOfTodo(deps.db, todoRow) : undefined;
    targetActive =
      todoRow !== undefined &&
      todoRow.teamId === row.teamId &&
      todoRow.archivedAt === null &&
      projectRow !== undefined &&
      projectRow.teamId === row.teamId &&
      projectRow.archivedAt === null;
  }
  if (row.kind !== 'webhook' || !row.enabled || !targetActive) {
    return { result: 'ignored', deliveryId };
  }
  const bodyObject = objectValue(input.payload);
  const filterPayload = {
    ...bodyObject,
    payload: input.payload ?? null,
    headers: input.headers ?? {},
  };
  const causedByAutomationId =
    typeof bodyObject.causedByAutomationId === 'string'
      ? bodyObject.causedByAutomationId
      : (input.headers?.[CAIRN_HEADERS.automationId] ?? null);
  const triggerKey = automationTriggerKey({
    triggerKind: 'webhook',
    deliveryId,
    payload: input.payload ?? null,
  });
  const deliveries = row.webhookDeliveries ?? [];
  if (deliveries.includes(deliveryId)) {
    recordAutomationDuplicate(deps.db, row, {
      triggerKind: 'webhook',
      causedByAutomationId,
      error: 'duplicate webhook delivery',
    });
    return { result: 'duplicate', deliveryId };
  }
  if (
    (input.parseError === true && row.triggerSpec?.filter !== undefined) ||
    evaluateAutomationIngress(deps.db, row, {
      triggerKind: 'webhook',
      triggerKey,
      causedByAutomationId,
      payload: filterPayload,
    }) !== 'accept'
  ) {
    return { result: 'ignored', deliveryId };
  }
  const result = deps.db.transaction(
    (tx) => {
      const fresh = tx.select().from(schedule).where(eq(schedule.id, row.id)).get();
      if (fresh?.kind !== 'webhook' || !fresh.enabled) {
        return 'ignored' as const;
      }
      const freshDeliveries = fresh.webhookDeliveries ?? [];
      if (freshDeliveries.includes(deliveryId)) return 'duplicate' as const;
      const now = nowMs();
      tx.update(schedule)
        .set({
          webhookDeliveries: [...freshDeliveries, deliveryId].slice(-DELIVERY_HISTORY_LIMIT),
          webhookLastUsedAt: now,
          lastWebhookPayload: formatWebhookPayload(input.payload),
          nextRunAt: now,
          retryNotBefore: null,
          lastTriggerKey: triggerKey,
        })
        .where(eq(schedule.id, row.id))
        .run();
      clearScheduleDueEvent(tx, row.id);
      return 'fired' as const;
    },
    { behavior: 'immediate' },
  );
  if (result === 'fired') notifyScheduleClock(deps.db);
  return { result, deliveryId };
}
