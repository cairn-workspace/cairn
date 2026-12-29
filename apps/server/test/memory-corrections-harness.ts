import { and, asc, eq, isNull, ne, or, sql } from 'drizzle-orm';
import type { Db } from '../src/db/client.js';
import { agentMemory } from '../src/db/schema.js';

export function hasCheckPointerText(text: string): boolean {
  const lastClose = text.lastIndexOf(')');
  if (lastClose < 0) return false;
  return /\(todo:[^)]/i.test(text.slice(0, lastClose));
}

export const RECURRENCE_NEXT =
  'This rule was repeated. If a repository check (regression test, lint rule, or CI gate) can stop it, offer in your reply to dispatch a task that adds that check (recommended) or keep it as advice — never install a check unasked. When the owner accepts, call dispatch_task citing the correction, then memory_write on this rule to add one pointer to the task link. When the owner declines, leave the rule unmarked. If no check can enforce it, state so plainly and keep it as advice.';

export function listStoredMemoryEntries(
  db: Db,
  scope: { agentId: string; teamId: string; threadId?: string; teamScoped?: boolean },
  includeInvalid = false,
) {
  const owner =
    scope.teamScoped !== false
      ? and(
          eq(agentMemory.teamId, scope.teamId),
          isNull(agentMemory.adoptedFrom),
          eq(agentMemory.independent, false),
        )
      : and(eq(agentMemory.agentId, scope.agentId), eq(agentMemory.teamId, scope.teamId));
  const scratchpad =
    scope.threadId === undefined
      ? ne(agentMemory.layer, 'scratchpad')
      : or(ne(agentMemory.layer, 'scratchpad'), eq(agentMemory.threadId, scope.threadId));
  return db
    .select()
    .from(agentMemory)
    .where(and(owner, includeInvalid ? undefined : isNull(agentMemory.invalidAt), scratchpad))
    .orderBy(asc(agentMemory.createdAt), sql`${agentMemory}.rowid`)
    .all();
}
