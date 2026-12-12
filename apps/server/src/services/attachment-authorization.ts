import { parseAttachmentTokenLines } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { todo } from '../db/schema.js';

const ATTACHMENT_REF_RE =
  /!?\[[^\]\n]*\]\(attachment:([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,10})?)?)\)|\battachment:([A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+(?:\.[A-Za-z0-9]{1,10})?)?)\b/g;

export function normalizeAttachmentIdRef(ref: string): string {
  let value = ref.trim();
  const slash = value.indexOf('/');
  if (slash >= 0) value = value.slice(slash + 1);
  const dot = value.lastIndexOf('.');
  if (dot > 0) value = value.slice(0, dot);
  return value;
}

export function attachmentIdsInUserText(text: string, teamId: string): string[] {
  const ids: string[] = [];
  for (const ref of parseAttachmentTokenLines(text)) {
    const slash = ref.key.indexOf('/');
    if (slash < 0 || ref.key.slice(0, slash) !== teamId) continue;
    if (ref.attachmentId === '' || ids.includes(ref.attachmentId)) continue;
    ids.push(ref.attachmentId);
  }
  // Also capture non-image markdown links / bare attachment:<id> refs.
  for (const match of text.matchAll(ATTACHMENT_REF_RE)) {
    const raw = match[1] ?? match[2];
    if (!raw) continue;
    const hasTeam = raw.includes('/');
    if (hasTeam) {
      const slash = raw.indexOf('/');
      if (raw.slice(0, slash) !== teamId) continue;
    }
    const id = normalizeAttachmentIdRef(raw);
    if (id === '' || ids.includes(id)) continue;
    ids.push(id);
  }
  return ids;
}

export function addUserMessageAttachmentGrants(
  db: Db,
  todoId: string,
  teamId: string,
  text: string,
): void {
  const found = attachmentIdsInUserText(text, teamId);
  if (found.length === 0) return;
  const row = db
    .select({ ids: todo.userMessageAttachmentIds })
    .from(todo)
    .where(eq(todo.id, todoId))
    .get();
  if (!row) return;
  const next = [...row.ids];
  for (const id of found) {
    if (!next.includes(id)) next.push(id);
  }
  if (next.length === row.ids.length) return;
  db.update(todo).set({ userMessageAttachmentIds: next }).where(eq(todo.id, todoId)).run();
}

export function todoAuthorizesAttachment(db: Db, todoId: string, attachmentId: string): boolean {
  const row = db
    .select({
      spec: todo.userSpecAttachmentIds,
      message: todo.userMessageAttachmentIds,
    })
    .from(todo)
    .where(eq(todo.id, todoId))
    .get();
  if (!row) return false;
  return row.spec.includes(attachmentId) || row.message.includes(attachmentId);
}
