import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { asc, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, build, designVersion } from '../../db/schema.js';
import { recordDesignVersion } from '../../runtime/tasks/artifact-versions.js';

function readLegacyReportSha(
  attachmentsDir: string | undefined,
  storageKey: string,
  fallback: string | null,
): string | null {
  if (fallback !== null) return fallback;
  if (attachmentsDir === undefined) return null;
  const path = join(attachmentsDir, storageKey);
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function backfillInfoReportVersions(db: Db, attachmentsDir?: string): number {
  const existing = new Set(
    db
      .select({ attachmentId: designVersion.attachmentId })
      .from(designVersion)
      .all()
      .map((r) => r.attachmentId),
  );
  const rows = db
    .select({
      todoId: build.todoId,
      teamId: attachment.teamId,
      attachmentId: attachment.id,
      fileName: attachment.fileName,
      storageKey: attachment.storageKey,
      sha256: attachment.sha256,
      createdBy: attachment.createdBy,
      createdAt: attachment.createdAt,
    })
    .from(build)
    .innerJoin(attachment, eq(build.reportAttachmentId, attachment.id))
    .orderBy(asc(build.createdAt))
    .all();
  let inserted = 0;
  for (const row of rows) {
    if (existing.has(row.attachmentId)) continue;
    const version = recordDesignVersion(db, {
      teamId: row.teamId,
      todoId: row.todoId,
      fileName: row.fileName,
      attachmentId: row.attachmentId,
      sha256: readLegacyReportSha(attachmentsDir, row.storageKey, row.sha256),
      createdBy: row.createdBy,
      createdAt: row.createdAt,
    });
    if (version !== undefined) {
      existing.add(row.attachmentId);
      inserted += 1;
    }
  }
  return inserted;
}
