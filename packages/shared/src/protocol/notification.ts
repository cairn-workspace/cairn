import { z } from 'zod';
import { serverNoticeSchema } from '../i18n/server-notice.js';
import { UI_SHARED } from '../i18n/ui/shared.js';
import { epochMs, recordId } from './common.js';

export const NOTIFICATION_TYPES = [
  'plan_ready',
  'build_review',
  'coordinator_handoff',
  'chief_message',
  'quota_wait',
  'model_fallback',
  'todo_done',
  'todo_failed',
  'schedule_run',
  'marked_unread',
] as const;
export const SILENT_NOTIFICATION_TYPES: readonly NotificationType[] = [
  'todo_done',
  'todo_failed',
  'marked_unread',
];
export const notificationTypeSchema = z.enum(NOTIFICATION_TYPES);
export type NotificationType = z.infer<typeof notificationTypeSchema>;

export const notificationChannelSchema = z.enum(['in_app']);

export const notificationEntityRefSchema = z.object({
  title: z.string(),
  projectId: recordId.nullable(),
  seqNum: z.number().int().nullable(),
});

export const notificationRecordSchema = z.object({
  teamId: recordId,
  userId: recordId,
  type: notificationTypeSchema,
  entityId: recordId,
  entityRef: notificationEntityRefSchema,
  agent: z.object({
    name: z.string(),
    avatarUrl: z.string().nullable(),
  }),
  snippet: z.string().nullable(),
  notice: serverNoticeSchema.nullable().default(null),
  id: z.string(),
  readAt: epochMs.nullable(),
  createdAt: epochMs,
  channels: z.array(notificationChannelSchema),
});
export type NotificationRecord = z.infer<typeof notificationRecordSchema>;

export const notificationsResponseSchema = z.object({
  unreadThreadIds: z.array(z.string()),
});
export type NotificationsResponse = z.infer<typeof notificationsResponseSchema>;

export const NOTIFICATION_BANNER_COPY = {
  title: UI_SHARED['notification.banner.title'].zh,
  body: UI_SHARED['notification.banner.body'].zh,
  action: UI_SHARED['notification.banner.action'].zh,
} as const;
