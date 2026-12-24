import type { Locale } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { user } from '../../db/schema.js';

export function localeOfUser(db: Pick<Db, 'select'>, userId: string): Locale {
  return (
    db.select({ locale: user.locale }).from(user).where(eq(user.id, userId)).get()?.locale ?? 'zh'
  );
}

export function localeOfTeam(db: Pick<Db, 'select'>): Locale {
  return db.select({ locale: user.locale }).from(user).limit(1).get()?.locale ?? 'zh';
}
