import {
  type ArtifactListEntry,
  artifactKindOf,
  chiefDigestThreadId,
  chiefMemoryThreadId,
  isChiefBackgroundThreadId,
} from '@cairn/shared';
import { and, desc, eq, isNotNull } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, chiefThread, designVersion, project, todo } from '../../db/schema.js';

type Origin = Pick<ArtifactListEntry, 'source' | 'projectId'> & { archivedAt: number | null };

function isSideThread(id: string, chiefId: string): boolean {
  return (
    id === chiefDigestThreadId(chiefId) ||
    id === chiefMemoryThreadId(chiefId) ||
    isChiefBackgroundThreadId(id)
  );
}

function versionRows(db: Db, teamId: string) {
  return db
    .select({
      scopeKey: designVersion.scopeKey,
      fileName: designVersion.fileName,
      attachmentId: designVersion.attachmentId,
      createdAt: designVersion.createdAt,
      todoId: todo.id,
      todoTitle: todo.title,
      todoProjectId: todo.projectId,
      todoArchivedAt: todo.archivedAt,
      threadId: chiefThread.id,
      threadChiefId: chiefThread.chiefId,
      threadTitle: chiefThread.title,
      threadProjectId: chiefThread.projectId,
      threadArchivedAt: chiefThread.archivedAt,
      sizeBytes: attachment.sizeBytes,
      fileStatus: attachment.status,
    })
    .from(designVersion)
    .leftJoin(todo, eq(todo.id, designVersion.todoId))
    .leftJoin(chiefThread, eq(chiefThread.id, designVersion.threadId))
    .leftJoin(attachment, eq(attachment.id, designVersion.attachmentId))
    .where(eq(designVersion.teamId, teamId))
    .orderBy(desc(designVersion.seq))
    .all();
}

type VersionRow = ReturnType<typeof versionRows>[number];

function originOf(row: VersionRow): Origin | null {
  if (row.todoId !== null && row.todoTitle !== null && row.todoProjectId !== null) {
    return {
      source: { type: 'task', todoId: row.todoId, title: row.todoTitle },
      projectId: row.todoProjectId,
      archivedAt: row.todoArchivedAt,
    };
  }
  if (
    row.threadId !== null &&
    row.threadChiefId !== null &&
    row.threadTitle !== null &&
    !isSideThread(row.threadId, row.threadChiefId)
  ) {
    return {
      source: { type: 'chat', threadId: row.threadId, title: row.threadTitle },
      projectId: row.threadProjectId,
      archivedAt: row.threadArchivedAt,
    };
  }
  return null;
}

export function listTeamArtifacts(
  db: Db,
  teamId: string,
  opts: { archived: boolean },
): ArtifactListEntry[] {
  const archivedProjects = new Set(
    db
      .select({ id: project.id })
      .from(project)
      .where(and(eq(project.teamId, teamId), isNotNull(project.archivedAt)))
      .all()
      .map((row) => row.id),
  );
  const files = new Map<string, { latest: VersionRow; count: number }>();
  for (const row of versionRows(db, teamId)) {
    const key = `${row.scopeKey}\0${row.fileName}`;
    const file = files.get(key);
    if (file === undefined) files.set(key, { latest: row, count: 1 });
    else file.count += 1;
  }
  const entries: ArtifactListEntry[] = [];
  for (const { latest, count } of files.values()) {
    const origin = originOf(latest);
    if (origin === null || latest.fileStatus !== 'ready' || latest.sizeBytes === null) continue;
    const archived =
      origin.archivedAt !== null ||
      (origin.projectId !== null && archivedProjects.has(origin.projectId));
    if (archived !== opts.archived) continue;
    entries.push({
      scopeKey: latest.scopeKey,
      fileName: latest.fileName,
      kind: artifactKindOf(latest.fileName),
      attachmentId: latest.attachmentId,
      sizeBytes: latest.sizeBytes,
      versionCount: count,
      updatedAt: latest.createdAt,
      projectId: origin.projectId,
      archived,
      source: origin.source,
    });
  }
  return entries.sort((a, b) => b.updatedAt - a.updatedAt || a.fileName.localeCompare(b.fileName));
}
