import { type ApprovalOption, approvalOptions, redactSecrets } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { todo } from '../../db/schema.js';
import { localeOfTeam } from '../../system/user-locale.js';

export function buildForwardApprovalCardFields(
  db: Db,
  sessionId: string,
  rawCommand?: string,
): { todoId?: string; command?: string; options: ApprovalOption[] } {
  const linkedTodo = db
    .select({ id: todo.id })
    .from(todo)
    .where(eq(todo.latestBuildId, sessionId))
    .get();
  const trimmed = typeof rawCommand === 'string' ? rawCommand.trim() : '';
  const command = trimmed.length > 0 ? String(redactSecrets(trimmed).value).trim() : '';
  return {
    ...(linkedTodo !== undefined ? { todoId: linkedTodo.id } : {}),
    ...(command.length > 0 ? { command } : {}),
    options: approvalOptions(localeOfTeam(db), ['approve', 'refuse']),
  };
}
