import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ArtifactOfAttachment,
  artifactKindOf,
  type DesignPageRecord,
  type DesignVersionRecord,
  isArtifactName,
} from '@cairn/shared';
import { and, desc, eq, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, designVersion } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId } from '../../lib/ids.js';

type VersionRow = typeof designVersion.$inferSelect;

export interface DesignVersionInput {
  teamId: string;
  /** Task-scoped artifacts keep the historical `todoId` scope. */
  todoId?: string | null;
  /** Coordinator-thread artifacts are scoped as `thread:<threadId>`. */
  threadId?: string | null;
  fileName: string;
  attachmentId: string;
  sha256: string | null;
  createdBy: string;
  createdAt: number;
}

/** One stable scope for both task artifacts and Coordinator-thread artifacts. */
export function artifactScopeKey(input: {
  todoId?: string | null;
  threadId?: string | null;
}): string {
  if (input.todoId !== undefined && input.todoId !== null && input.todoId !== '') {
    return input.todoId;
  }
  if (input.threadId !== undefined && input.threadId !== null && input.threadId !== '') {
    return `thread:${input.threadId}`;
  }
  throw new HttpError(400, 'an artifact needs a todoId or a threadId');
}

function currentVersion(db: Db, scopeKey: string, fileName: string): VersionRow | undefined {
  return db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.scopeKey, scopeKey), eq(designVersion.fileName, fileName)))
    .orderBy(desc(designVersion.seq))
    .get();
}

export function recordDesignVersion(db: Db, input: DesignVersionInput): VersionRow | undefined {
  if (!isArtifactName(input.fileName)) return undefined;
  const scopeKey = artifactScopeKey(input);
  const current = currentVersion(db, scopeKey, input.fileName);
  if (current !== undefined && input.sha256 !== null && current.sha256 === input.sha256) {
    return undefined;
  }
  const row: VersionRow = {
    id: newRecordId(),
    teamId: input.teamId,
    todoId: input.todoId ?? null,
    threadId: input.threadId ?? null,
    scopeKey,
    fileName: input.fileName,
    seq: (current?.seq ?? 0) + 1,
    attachmentId: input.attachmentId,
    sha256: input.sha256,
    source: 'agent',
    restoredFromVersionId: null,
    createdBy: input.createdBy,
    createdAt: input.createdAt,
  };
  db.insert(designVersion).values(row).run();
  return row;
}

function versionRecord(db: Db, row: VersionRow): DesignVersionRecord {
  const size = db
    .select({ sizeBytes: attachment.sizeBytes })
    .from(attachment)
    .where(eq(attachment.id, row.attachmentId))
    .get();
  const restored =
    row.restoredFromVersionId === null
      ? undefined
      : db
          .select({ seq: designVersion.seq })
          .from(designVersion)
          .where(eq(designVersion.id, row.restoredFromVersionId))
          .get();
  return {
    id: row.id,
    todoId: row.todoId ?? '',
    fileName: row.fileName,
    seq: row.seq,
    attachmentId: row.attachmentId,
    sizeBytes: size?.sizeBytes ?? 0,
    source: row.source,
    restoredFromSeq: restored?.seq ?? null,
    createdAt: row.createdAt,
  };
}

export function listDesignPages(db: Db, teamId: string, scopeKey: string): DesignPageRecord[] {
  const rows = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.scopeKey, scopeKey), eq(designVersion.teamId, teamId)))
    .orderBy(desc(designVersion.seq))
    .all();
  const pages = new Map<string, { latest: VersionRow; count: number }>();
  for (const row of rows) {
    const page = pages.get(row.fileName);
    if (page === undefined) pages.set(row.fileName, { latest: row, count: 1 });
    else page.count += 1;
  }
  return [...pages.values()].map(({ latest, count }) => ({
    fileName: latest.fileName,
    kind: artifactKindOf(latest.fileName),
    current: versionRecord(db, latest),
    versionCount: count,
    openComments: 0,
    shareToken: null,
  }));
}

export function listDesignVersions(
  db: Db,
  teamId: string,
  scopeKey: string,
  fileName: string,
): DesignVersionRecord[] {
  return db
    .select()
    .from(designVersion)
    .where(
      and(
        eq(designVersion.scopeKey, scopeKey),
        eq(designVersion.teamId, teamId),
        eq(designVersion.fileName, fileName),
      ),
    )
    .orderBy(desc(designVersion.seq))
    .all()
    .map((row) => versionRecord(db, row));
}

export function artifactOfAttachment(
  db: Db,
  teamId: string,
  attachmentId: string,
): ArtifactOfAttachment {
  const version = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.attachmentId, attachmentId), eq(designVersion.teamId, teamId)))
    .orderBy(desc(designVersion.seq))
    .get();
  if (!version) throw new HttpError(404, `artifact of attachment ${attachmentId}`);
  const count = db
    .select({ n: sql<number>`count(*)` })
    .from(designVersion)
    .where(
      and(
        eq(designVersion.scopeKey, version.scopeKey),
        eq(designVersion.fileName, version.fileName),
      ),
    )
    .get();
  return {
    todoId: version.todoId ?? '',
    scopeKey: version.scopeKey,
    fileName: version.fileName,
    kind: artifactKindOf(version.fileName),
    versionId: version.id,
    versionSeq: version.seq,
    versionCount: count?.n ?? 1,
    openComments: 0,
  };
}

export function requireDesignVersion(db: Db, teamId: string, versionId: string): VersionRow {
  const row = db
    .select()
    .from(designVersion)
    .where(and(eq(designVersion.id, versionId), eq(designVersion.teamId, teamId)))
    .get();
  if (!row) throw new HttpError(404, `design version ${versionId}`);
  return row;
}

export function readDesignVersionHtml(
  db: Db,
  attachmentsDir: string,
  version: Pick<VersionRow, 'attachmentId' | 'teamId' | 'fileName'>,
): Buffer {
  if (artifactKindOf(version.fileName) !== 'page') {
    throw new HttpError(404, `design page ${version.fileName}`);
  }
  const file = db
    .select({ storageKey: attachment.storageKey, status: attachment.status })
    .from(attachment)
    .where(and(eq(attachment.id, version.attachmentId), eq(attachment.teamId, version.teamId)))
    .get();
  if (file?.status !== 'ready') throw new HttpError(410, 'design version file is gone');
  try {
    return readFileSync(join(attachmentsDir, file.storageKey));
  } catch {
    throw new HttpError(410, 'design version file is gone');
  }
}

export const DESIGN_PAGE_SANDBOX = 'sandbox allow-scripts allow-forms allow-downloads';
const PRINT_SCRIPT =
  '<script>addEventListener("load",function(){setTimeout(function(){print()},300)})</script>';

export function designPageResponse(html: Buffer, opts: { print: boolean }): Response {
  const body = opts.print ? Buffer.concat([html, Buffer.from(PRINT_SCRIPT)]) : html;
  return new Response(new Uint8Array(body), {
    status: 200,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-length': String(body.length),
      'cache-control': 'private, max-age=60',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
      'content-security-policy': opts.print
        ? `${DESIGN_PAGE_SANDBOX} allow-modals; frame-ancestors 'none'`
        : `${DESIGN_PAGE_SANDBOX}; frame-ancestors 'none'`,
    },
  });
}
