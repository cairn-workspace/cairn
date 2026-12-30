import { and, desc, eq, lt, or, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { compactionMarkerOf } from '../../runtime/conversations/compaction-state.js';

const SNIPPET_CHARS = 200;
const SNIPPET_LEAD_CHARS = 80;

export interface HistoryScope {
  threadId: string;
  userId: string;
  teamId: string;
}

export function requireOwnThread(
  db: Db,
  scope: HistoryScope,
): { id: string; projectId: string | null } {
  const thread = db
    .select({ id: chiefThread.id, projectId: chiefThread.projectId })
    .from(chiefThread)
    .where(
      and(
        eq(chiefThread.id, scope.threadId),
        eq(chiefThread.userId, scope.userId),
        eq(chiefThread.teamId, scope.teamId),
      ),
    )
    .get();
  if (!thread) throw new HttpError(404, `chief thread ${scope.threadId}`);
  return thread;
}

export function foldSearchText(text: string): string {
  return text.normalize('NFKC').toLowerCase();
}

function originalOffset(text: string, foldedIndex: number): number {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (foldSearchText(text.slice(0, mid)).length >= foldedIndex) high = mid;
    else low = mid + 1;
  }
  return low;
}

export function snippetAround(
  text: string,
  folded: string,
  foldedTerms: string[],
  opts?: { maxChars?: number; leadChars?: number },
): string {
  const maxChars = opts?.maxChars ?? SNIPPET_CHARS;
  const leadChars = opts?.leadChars ?? SNIPPET_LEAD_CHARS;
  const index = Math.min(...foldedTerms.map((term) => folded.indexOf(term)).filter((i) => i >= 0));
  const start = Math.max(0, originalOffset(text, index) - leadChars);
  return text.slice(start, start + maxChars);
}

export function previousMarkerAt(db: Db, threadId: string, before: number): number | null {
  let cursor: { createdAt: number; rowid: number } | undefined;
  for (;;) {
    const rows = db
      .select({
        content: chiefMessage.content,
        createdAt: chiefMessage.createdAt,
        rowid: sql<number>`rowid`,
      })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          eq(chiefMessage.role, 'system'),
          lt(chiefMessage.createdAt, cursor?.createdAt ?? before),
          cursor === undefined
            ? undefined
            : or(
                lt(chiefMessage.createdAt, cursor.createdAt),
                and(eq(chiefMessage.createdAt, cursor.createdAt), sql`rowid < ${cursor.rowid}`),
              ),
        ),
      )
      .orderBy(desc(chiefMessage.createdAt), sql`rowid desc`)
      .limit(200)
      .all();
    for (const row of rows) {
      const marker = compactionMarkerOf(row.content);
      if (marker !== null) return marker.boundaryAt ?? row.createdAt;
    }
    const last = rows.at(-1);
    if (rows.length < 200 || last === undefined) return null;
    cursor = last;
  }
}
