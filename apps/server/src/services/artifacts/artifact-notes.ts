import {
  type ArtifactNoteCreate,
  type ArtifactNoteListQuery,
  type ArtifactNoteRecord,
  type ArtifactNoteUpdate,
  isImageAttachmentExt,
  parseAttachmentTokenLines,
  taskAppNoteScope,
  todoOfAppNoteScope,
} from '@cairn/shared';
import { and, asc, eq, inArray, isNotNull, isNull, max } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { teamUserWhere } from '../../db/owner-where.js';
import { artifactNote, designVersion, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';

export interface NoteOwner {
  teamId: string;
  userId: string;
}

type NoteRow = typeof artifactNote.$inferSelect;

function ownerWhere(owner: NoteOwner) {
  return teamUserWhere(artifactNote, owner);
}

function imageKeyOf(teamId: string, token: string): string {
  const refs = parseAttachmentTokenLines(token.trim());
  const ref = refs[0];
  if (refs.length !== 1 || ref === undefined || !isImageAttachmentExt(ref.ext)) {
    throw new HttpError(400, 'a note carries one image attachment token');
  }
  if (!ref.key.startsWith(`${teamId}/`)) {
    throw new HttpError(403, 'attachment belongs to another team');
  }
  return ref.key;
}

function deliveryKey(scopeKey: string, fileName: string): string {
  return todoOfAppNoteScope(scopeKey) === null ? `${scopeKey}\0${fileName}` : scopeKey;
}

function latestDeliveries(
  db: Db,
  teamId: string,
  scopeKeys: string[],
  fileNames: string[],
): Map<string, number> {
  if (scopeKeys.length === 0 || fileNames.length === 0) return new Map();
  const rows = db
    .select({
      scopeKey: designVersion.scopeKey,
      fileName: designVersion.fileName,
      at: max(designVersion.createdAt),
    })
    .from(designVersion)
    .where(
      and(
        eq(designVersion.teamId, teamId),
        eq(designVersion.source, 'agent'),
        inArray(designVersion.scopeKey, scopeKeys),
        inArray(designVersion.fileName, fileNames),
      ),
    )
    .groupBy(designVersion.scopeKey, designVersion.fileName)
    .all();
  return new Map([
    ...rows.map((row): [string, number] => [deliveryKey(row.scopeKey, row.fileName), row.at ?? 0]),
    ...finishedAppTurns(db, teamId, scopeKeys),
  ]);
}

function finishedAppTurns(db: Db, teamId: string, scopeKeys: string[]): [string, number][] {
  const todoIds = scopeKeys.flatMap((key) => todoOfAppNoteScope(key) ?? []);
  if (todoIds.length === 0) return [];
  return db
    .select({ todoId: todo.id, at: session.updatedAt })
    .from(todo)
    .innerJoin(session, eq(session.id, todo.latestBuildId))
    .where(and(eq(todo.teamId, teamId), inArray(todo.id, todoIds), eq(session.status, 'completed')))
    .all()
    .map((row) => [taskAppNoteScope(row.todoId), row.at]);
}

function noteSubjectExists(
  db: Db,
  teamId: string,
  input: Pick<ArtifactNoteCreate, 'scopeKey' | 'fileName'>,
): boolean {
  const appTodo = todoOfAppNoteScope(input.scopeKey);
  const found =
    appTodo !== null
      ? db
          .select({ id: todo.id })
          .from(todo)
          .where(and(eq(todo.teamId, teamId), eq(todo.id, appTodo), isNotNull(todo.app)))
          .get()
      : db
          .select({ id: designVersion.id })
          .from(designVersion)
          .where(
            and(
              eq(designVersion.teamId, teamId),
              eq(designVersion.scopeKey, input.scopeKey),
              eq(designVersion.fileName, input.fileName),
            ),
          )
          .get();
  return found !== undefined;
}

function recordOf(row: NoteRow, deliveredAt: number | undefined): ArtifactNoteRecord {
  return {
    id: row.id,
    scopeKey: row.scopeKey,
    fileName: row.fileName,
    versionLabel: row.versionLabel,
    n: row.n,
    anchor: row.anchor,
    body: row.body,
    token: row.token,
    route: row.route,
    createdAt: row.createdAt,
    sentAt: row.sentAt,
    status:
      row.sentAt === null
        ? 'draft'
        : deliveredAt !== undefined && deliveredAt > row.sentAt
          ? 'handled'
          : 'sent',
  };
}

export function listArtifactNotes(
  db: Db,
  owner: NoteOwner,
  filter?: ArtifactNoteListQuery,
): ArtifactNoteRecord[] {
  const predicates = [ownerWhere(owner)];
  if (filter?.scopeKey !== undefined) {
    predicates.push(eq(artifactNote.scopeKey, filter.scopeKey));
  }
  if (filter?.fileName !== undefined) {
    predicates.push(eq(artifactNote.fileName, filter.fileName));
  }
  const rows = db
    .select()
    .from(artifactNote)
    .where(and(...predicates))
    .orderBy(asc(artifactNote.createdAt))
    .all();
  const sentRows = rows.filter((row) => row.sentAt !== null);
  const delivered = latestDeliveries(
    db,
    owner.teamId,
    [...new Set(sentRows.map((row) => row.scopeKey))],
    [...new Set(sentRows.map((row) => row.fileName))],
  );
  const records = rows.map((row) =>
    recordOf(row, delivered.get(deliveryKey(row.scopeKey, row.fileName))),
  );
  return filter?.status !== undefined
    ? records.filter((record) => record.status === filter.status)
    : records;
}

export function createArtifactNote(
  db: Db,
  owner: NoteOwner,
  input: ArtifactNoteCreate,
  now: number = nowMs(),
): ArtifactNoteRecord {
  const attachmentKey = imageKeyOf(owner.teamId, input.token);
  if (!noteSubjectExists(db, owner.teamId, input)) {
    throw new HttpError(404, `artifact ${input.fileName}`);
  }
  const row: NoteRow = {
    id: newRecordId(),
    ...owner,
    ...input,
    attachmentKey,
    createdAt: now,
    sentAt: null,
  };
  db.insert(artifactNote).values(row).run();
  return recordOf(row, undefined);
}

export function updateArtifactNote(
  db: Db,
  owner: NoteOwner,
  noteId: string,
  patch: ArtifactNoteUpdate,
): ArtifactNoteRecord {
  const updates: Partial<Pick<NoteRow, 'body' | 'anchor'>> = {};
  if (patch.body !== undefined) updates.body = patch.body;
  if (patch.anchor !== undefined) updates.anchor = patch.anchor;
  const updated = db
    .update(artifactNote)
    .set(updates)
    .where(and(ownerWhere(owner), eq(artifactNote.id, noteId), isNull(artifactNote.sentAt)))
    .returning()
    .all();
  const row = updated[0];
  if (row === undefined) throw new HttpError(404, `unsent note ${noteId}`);
  return recordOf(row, undefined);
}

export function deleteArtifactNote(db: Db, owner: NoteOwner, noteId: string): void {
  const removed = db
    .delete(artifactNote)
    .where(and(ownerWhere(owner), eq(artifactNote.id, noteId), isNull(artifactNote.sentAt)))
    .returning({ id: artifactNote.id })
    .all();
  if (removed.length === 0) throw new HttpError(404, `unsent note ${noteId}`);
}

export function markArtifactNotesSent(
  db: Db,
  owner: NoteOwner,
  texts: readonly string[],
  at: number = nowMs(),
): number {
  const keys = [
    ...new Set(texts.flatMap((text) => parseAttachmentTokenLines(text).map((ref) => ref.key))),
  ];
  if (keys.length === 0) return 0;
  return db
    .update(artifactNote)
    .set({ sentAt: at })
    .where(
      and(
        ownerWhere(owner),
        isNull(artifactNote.sentAt),
        inArray(artifactNote.attachmentKey, keys),
      ),
    )
    .run().changes;
}
