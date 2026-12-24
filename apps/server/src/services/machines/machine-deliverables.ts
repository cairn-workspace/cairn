import { DELIVERABLES_MESSAGE_PREFIX } from '@cairn/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, build, message } from '../../db/schema.js';

export function retireTodoDeliverables(db: Db, todoIds: string[]): void {
  if (todoIds.length === 0) return;
  db.update(attachment)
    .set({ status: 'failed' })
    .where(and(inArray(attachment.todoId, todoIds), eq(attachment.scope, 'deliverable')))
    .run();
  const buildIds = db
    .select({ id: build.id })
    .from(build)
    .where(inArray(build.todoId, todoIds))
    .all()
    .map((b) => `${DELIVERABLES_MESSAGE_PREFIX}${b.id}`);
  if (buildIds.length > 0) db.delete(message).where(inArray(message.id, buildIds)).run();
}
