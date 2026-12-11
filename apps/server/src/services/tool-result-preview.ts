import { TOOL_RESULT_PAGE_CHARS } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { toolResult } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';

export function readToolResult(db: Db, threadId: string, args: Record<string, unknown>): string {
  const id = typeof args.id === 'string' ? args.id.replace(/^result:/, '').trim() : '';
  const row = db
    .select({ body: toolResult.body })
    .from(toolResult)
    .where(and(eq(toolResult.id, id), eq(toolResult.threadId, threadId)))
    .get();
  if (row === undefined) throw new HttpError(404, `no result ${id} in this conversation`);
  const total = row.body.length;
  const raw = typeof args.offset === 'number' && Number.isFinite(args.offset) ? args.offset : 0;
  const start = Math.min(Math.max(0, Math.floor(raw)), total);
  const end = Math.min(start + TOOL_RESULT_PAGE_CHARS, total);
  const tail =
    end < total
      ? `[result:${id}: ${total} characters, shown ${start}-${end}; next offset ${end}]`
      : `[result:${id}: ${total} characters, shown ${start}-${end}; end]`;
  return `${row.body.slice(start, end)}\n${tail}`;
}
