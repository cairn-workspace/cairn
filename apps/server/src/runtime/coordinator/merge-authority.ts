import { and, eq } from 'drizzle-orm';
import { todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { type CoordinatorMcpDeps, str } from './oar-coordinator-mcp-validation.js';
import { type OwnerMessage, ownerMessages, recordedMergeRequest } from './owner-messages.js';

const MIN_QUOTE_LENGTH = 2;

function comparable(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}#]+/gu, '');
}

// The model never sees message ids, so it quotes the owner and the server finds the message.
export function quotedOwnerMessage(
  deps: CoordinatorMcpDeps,
  args: Readonly<Record<string, unknown>>,
  key: 'ownerQuote' | 'mergeRequestQuote',
  recorded: OwnerMessage | null = null,
): string | null {
  const raw = str(args, key);
  if (raw === undefined) return null;
  const quote = comparable(raw);
  const turnIds = deps.turnOwnerMessageIds?.() ?? [];
  const said = deps.threadId == null ? [] : ownerMessages(deps.db, deps.threadId, turnIds);
  const found =
    quote.length < MIN_QUOTE_LENGTH
      ? undefined
      : [...said, ...(recorded === null ? [] : [recorded])].find((message) =>
          comparable(message.text).includes(quote),
        );
  if (found === undefined) {
    throw new HttpError(
      400,
      `${key} is not in any message the owner sent in this turn. Copy the owner's words exactly, or leave ${key} out.`,
    );
  }
  return found.id;
}

export function recordMergeRequest(
  deps: CoordinatorMcpDeps,
  target: { readonly todoId?: string | undefined; readonly sessionId?: string | undefined },
  messageId: string,
): void {
  const { todoId, sessionId } = target;
  if (todoId === undefined && sessionId === undefined) return;
  deps.db
    .update(todo)
    .set({ mergeRequestMessageId: messageId })
    .where(
      and(
        eq(todo.teamId, deps.teamId),
        todoId !== undefined ? eq(todo.id, todoId) : eq(todo.latestBuildId, sessionId ?? ''),
      ),
    )
    .run();
}

export function mergeAuthority(
  deps: CoordinatorMcpDeps,
  args: Readonly<Record<string, unknown>>,
  sessionId: string,
): string | null {
  const task = deps.db
    .select({ messageId: todo.mergeRequestMessageId })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionId), eq(todo.teamId, deps.teamId)))
    .get();
  const recorded = recordedMergeRequest(deps.db, deps.threadId, task?.messageId);
  return quotedOwnerMessage(deps, args, 'ownerQuote', recorded) ?? recorded?.id ?? null;
}
