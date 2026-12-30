import { COMPOSER_HISTORY_LIMIT } from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, session } from '../../db/schema.js';
import type { OarStreamStore } from '../../services/oar/oar-stream-store.js';

const SCAN_LIMIT = COMPOSER_HISTORY_LIMIT * 5;

export function readComposerHistory(
  db: Db,
  owner: { teamId: string; userId: string },
  options?: { store?: OarStreamStore },
): { entries: string[] } {
  const rows = db
    .select({ content: chiefMessage.content, createdAt: chiefMessage.createdAt })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefThread.teamId, owner.teamId),
        eq(chiefThread.userId, owner.userId),
        eq(chiefMessage.role, 'user'),
        eq(chiefMessage.origin, 'user'),
      ),
    )
    .orderBy(desc(chiefMessage.createdAt))
    .limit(SCAN_LIMIT)
    .all();

  const merged: Array<{ text: string; at: number }> = [];
  for (const row of rows) {
    if (typeof row.content !== 'string') continue;
    const text = row.content.trim();
    if (text === '') continue;
    merged.push({ text, at: Number(row.createdAt ?? 0) });
  }

  if (options?.store) {
    const workerSessions = db
      .select({ id: session.id })
      .from(session)
      .where(and(eq(session.teamId, owner.teamId), eq(session.kind, 'worker')))
      .all();
    for (const ws of workerSessions) {
      const meta = options.store.readSessionMetadata(ws.id);
      for (const input of meta?.ownerInputs ?? []) {
        const text = input.text.trim();
        if (text === '') continue;
        merged.push({ text, at: input.at });
      }
    }
  }

  merged.sort((a, b) => b.at - a.at);
  const entries: string[] = [];
  const seen = new Set<string>();
  for (const item of merged) {
    if (seen.has(item.text)) continue;
    seen.add(item.text);
    entries.push(item.text);
    if (entries.length === COMPOSER_HISTORY_LIMIT) break;
  }
  return { entries };
}
