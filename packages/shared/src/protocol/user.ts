import { z } from 'zod';
import { localeSchema } from '../i18n/server-notice.js';
import { recordId } from './common.js';

export const userRecordSchema = z.object({
  id: recordId,
  displayName: z.string(),
  avatarUrl: z.string().nullable(),
  locale: localeSchema.nullable().default(null),
  type: z.literal('user').optional(),
});
export type UserRecord = z.infer<typeof userRecordSchema>;

export const USER_DISPLAY_NAME_MAX = 120;

export const patchUserBodySchema = z
  .object({
    displayName: z.string().trim().min(1).max(USER_DISPLAY_NAME_MAX).optional(),
    locale: localeSchema.nullable().optional(),
  })
  .refine((body) => Object.values(body).some((value) => value !== undefined), {
    message: 'patch needs at least one field',
  });
export type PatchUserBody = z.infer<typeof patchUserBodySchema>;
