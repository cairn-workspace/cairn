import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { ATTACHMENT_KEY_SOURCE, isReportName, OAR_SESSION_PREFIX } from '@cairn/shared';
import { and, eq, like, lt, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, session, todo } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';

export const ATTACHMENT_PENDING_TTL_MS = 24 * 60 * 60 * 1000;
export const ATTACHMENT_ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000;
export const REPORT_RETENTION_DAYS = 30;
export const TEAM_ATTACHMENTS_QUOTA_BYTES = 3 * 1024 * 1024 * 1024;
export const ATTACHMENT_GC_INTERVAL_MS = 60 * 60 * 1000;
const UPLOAD_PART_GRACE_MS = 30 * 60 * 1000;
const UPLOAD_PART_RE = /\.part-[0-9a-f]{16}$/;

export interface GcLogger {
  info(meta: Record<string, unknown>, msg: string): void;
  debug(meta: Record<string, unknown>, msg: string): void;
}

export interface AttachmentGcStats {
  pending: number;
  orphan: number;
  expired: number;
  reclaimedBytes: number;
}

const KEY_RE = new RegExp(`attachment:(${ATTACHMENT_KEY_SOURCE})`, 'g');
const TOOL_ID_RE = /"attachmentId"\s*:\s*"([A-Za-z0-9_-]+)"/g;

interface RefCorpus {
  keys: Set<string>;
  ids: Set<string>;
  chunks: string[];
}

function isReferenced(corpus: RefCorpus, row: { id: string; storageKey: string }): boolean {
  if (corpus.keys.has(row.storageKey)) return true;
  if (corpus.ids.has(row.id)) return true;
  return corpus.chunks.some((c) => c.includes(row.id));
}

export const IMAGE_PREVIEW_WIDTHS = [360, 960] as const;
export type ImagePreviewWidth = (typeof IMAGE_PREVIEW_WIDTHS)[number];

function thumbnailKeyOf(row: { id: string; teamId: string }): string {
  return `${row.teamId}/${row.id}.thumb.jpg`;
}

export function imagePreviewKeyOf(
  row: { id: string; teamId: string },
  width: ImagePreviewWidth,
): string {
  return `${row.teamId}/${row.id}.w${width}.jpg`;
}

export function teamAttachmentBytes(db: Db, teamId: string): number {
  let total = 0;
  for (const r of db
    .select({ sizeBytes: attachment.sizeBytes })
    .from(attachment)
    .where(eq(attachment.teamId, teamId))
    .all()) {
    total += r.sizeBytes;
  }
  return total;
}

/** An expired report keeps its row, so that a link to it can say what happened. */
function isStored(row: { status: string }): boolean {
  return row.status === 'ready' || row.status === 'expired';
}

function expireArchivedReports(
  deps: { db: Db; attachmentsDir: string; logger: GcLogger },
  now: number,
  stats: AttachmentGcStats,
): void {
  const archivedBefore = now - REPORT_RETENTION_DAYS * 24 * 60 * 60 * 1000;
  const reports = deps.db
    .select({
      id: attachment.id,
      fileName: attachment.fileName,
      storageKey: attachment.storageKey,
      sizeBytes: attachment.sizeBytes,
    })
    .from(attachment)
    .innerJoin(todo, and(eq(todo.id, attachment.todoId), eq(todo.teamId, attachment.teamId)))
    .where(
      and(
        eq(attachment.status, 'ready'),
        like(attachment.createdBy, `${OAR_SESSION_PREFIX}%`),
        lt(todo.archivedAt, archivedBefore),
      ),
    )
    .all()
    .filter((row) => isReportName(row.fileName));
  for (const report of reports) {
    try {
      unlinkSync(join(deps.attachmentsDir, report.storageKey));
    } catch (err) {
      if (!isMissingFile(err)) {
        deps.logger.info(
          { attachmentId: report.id, err: String(err) },
          'report removal failed (kept for the next sweep)',
        );
        continue;
      }
    }
    deps.db
      .update(attachment)
      .set({ status: 'expired', sizeBytes: 0 })
      .where(eq(attachment.id, report.id))
      .run();
    stats.expired += 1;
    stats.reclaimedBytes += report.sizeBytes;
  }
}

export function* sweepAttachmentBatches(
  deps: { db: Db; attachmentsDir: string; logger: GcLogger },
  now: number = nowMs(),
): Generator<void, AttachmentGcStats> {
  const stats: AttachmentGcStats = { pending: 0, orphan: 0, expired: 0, reclaimedBytes: 0 };
  expireArchivedReports(deps, now, stats);
  const rows = deps.db.select().from(attachment).all();
  const pendingCutoff = now - ATTACHMENT_PENDING_TTL_MS;
  const orphanCutoff = now - ATTACHMENT_ORPHAN_GRACE_MS;
  const pendingVictims = rows.filter((r) => !isStored(r) && r.createdAt < pendingCutoff);
  const orphanCandidates = rows.filter((r) => isStored(r) && r.createdAt < orphanCutoff);
  let orphans: typeof rows = [];
  if (orphanCandidates.length > 0) {
    const initialChanges = deps.db.get<{ changes: number }>(
      sql`select total_changes() as changes`,
    )?.changes;
    orphans = orphanCandidates;
    const sources = [
      { table: 'todo', cursor: 'id', content: 'spec', json: false },
      { table: 'message', cursor: 'id', content: 'content', json: true },
      { table: 'chief_message', cursor: 'id', content: 'content', json: true },
      { table: 'plan', cursor: 'id', content: 'content', json: false },
      { table: 'composer_draft', cursor: 'id', content: 'content', json: false },
      { table: 'artifact_note', cursor: 'id', content: 'token', json: false },
      { table: 'design_version', cursor: 'id', content: 'attachmentId', json: false },
    ];
    for (const source of sources) {
      let cursor: string | null = null;
      while (orphans.length > 0) {
        const batch: { cursor: string; content: string }[] = deps.db.all(sql`
          select ${sql.raw(source.cursor)} as cursor, ${sql.raw(source.content)} as content
          from ${sql.raw(source.table)}
          ${cursor === null ? sql`` : sql`where ${sql.raw(source.cursor)} > ${cursor}`}
          order by ${sql.raw(source.cursor)} limit 128
        `);
        const corpus: RefCorpus = { keys: new Set(), ids: new Set(), chunks: [] };
        for (const row of batch) {
          const content: unknown = source.json
            ? typeof row.content === 'string'
              ? JSON.parse(row.content)
              : row.content
            : row.content;
          const text =
            source.json && typeof content !== 'string' ? JSON.stringify(content) : String(content);
          if (text.length === 0) continue;
          corpus.chunks.push(text);
          KEY_RE.lastIndex = 0;
          let keyMatch = KEY_RE.exec(text);
          while (keyMatch !== null) {
            corpus.keys.add(keyMatch[1] ?? '');
            keyMatch = KEY_RE.exec(text);
          }
          TOOL_ID_RE.lastIndex = 0;
          let idMatch = TOOL_ID_RE.exec(text);
          while (idMatch !== null) {
            corpus.ids.add(idMatch[1] ?? '');
            idMatch = TOOL_ID_RE.exec(text);
          }
        }
        orphans = orphans.filter((row) => !isReferenced(corpus, row));
        if (batch.length < 128) break;
        cursor = batch.at(-1)?.cursor ?? null;
        yield;
        if (
          deps.db.get<{ changes: number }>(sql`select total_changes() as changes`)?.changes !==
          initialChanges
        ) {
          deps.logger.info({}, 'attachment gc deferred after database writes');
          return stats;
        }
      }
    }
  }
  const reap = (victims: typeof rows, kind: 'pending' | 'orphan') => {
    for (const v of victims) {
      try {
        unlinkSync(join(deps.attachmentsDir, v.storageKey));
      } catch (err) {
        if (!isMissingFile(err)) {
          deps.logger.info(
            { attachmentId: v.id, key: v.storageKey, err: String(err) },
            'attachment gc unlink failed (row kept for the next sweep)',
          );
          continue;
        }
      }
      const thumbKey = thumbnailKeyOf(v);
      try {
        unlinkSync(join(deps.attachmentsDir, thumbKey));
      } catch (err) {
        if (!isMissingFile(err)) {
          deps.logger.info(
            { attachmentId: v.id, key: thumbKey, err: String(err) },
            'attachment gc thumbnail unlink failed',
          );
        }
      }
      for (const width of IMAGE_PREVIEW_WIDTHS) {
        const previewKey = imagePreviewKeyOf(v, width);
        try {
          unlinkSync(join(deps.attachmentsDir, previewKey));
        } catch (err) {
          if (!isMissingFile(err)) {
            deps.logger.info(
              { attachmentId: v.id, key: previewKey, width, err: String(err) },
              'attachment gc preview unlink failed',
            );
          }
        }
      }
      deps.db.delete(attachment).where(eq(attachment.id, v.id)).run();
      if (kind === 'pending') stats.pending += 1;
      else stats.orphan += 1;
      stats.reclaimedBytes += v.sizeBytes;
      deps.logger.debug(
        { attachmentId: v.id, key: v.storageKey, sizeBytes: v.sizeBytes },
        `attachment gc reaped ${kind}`,
      );
    }
  };
  reap(pendingVictims, 'pending');
  reap(orphans, 'orphan');
  deps.logger.info(
    { ...stats },
    `attachment gc: ${stats.pending} pending, ${stats.orphan} orphan, ${stats.expired} expired, ${stats.reclaimedBytes} bytes reclaimed`,
  );
  return stats;
}

function isMissingFile(err: unknown): boolean {
  return typeof err === 'object' && err !== null && 'code' in err && err.code === 'ENOENT';
}

export function sweepUploadParts(
  deps: { attachmentsDir: string; logger: GcLogger },
  now: number = nowMs(),
): number {
  if (!existsSync(deps.attachmentsDir)) return 0;
  const cutoff = now - UPLOAD_PART_GRACE_MS;
  let removed = 0;
  for (const team of readdirSync(deps.attachmentsDir, { withFileTypes: true })) {
    if (!team.isDirectory()) continue;
    const dir = join(deps.attachmentsDir, team.name);
    for (const name of readdirSync(dir)) {
      if (!UPLOAD_PART_RE.test(name)) continue;
      const abs = join(dir, name);
      try {
        if (statSync(abs).mtimeMs > cutoff) continue;
        unlinkSync(abs);
        removed += 1;
      } catch (err) {
        if (!isMissingFile(err)) {
          deps.logger.info({ path: abs, err: String(err) }, 'upload part gc unlink failed');
        }
      }
    }
  }
  return removed;
}

export function sweepStepSessions(
  deps: { db: Db; attachmentsDir: string; logger: GcLogger },
  now: number = nowMs(),
): { orphan: number; reclaimedBytes: number } {
  const dir = join(deps.attachmentsDir, 'step-sessions');
  const stats = { orphan: 0, reclaimedBytes: 0 };
  if (!existsSync(dir)) return stats;
  const orphanCutoff = now - ATTACHMENT_ORPHAN_GRACE_MS;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const stepId = name.slice(0, -'.jsonl'.length);
    const live =
      deps.db
        .select({ id: session.id })
        .from(session)
        .where(
          and(
            eq(session.id, stepId),
            sql`${session.status} in ('opening', 'active', 'stopping', 'warm_idle')`,
          ),
        )
        .get() !== undefined;
    if (live) continue;
    const abs = join(dir, name);
    let size = 0;
    let mtimeMs = now;
    try {
      const st = statSync(abs);
      size = st.size;
      mtimeMs = st.mtimeMs;
    } catch {
      continue;
    }
    if (mtimeMs > orphanCutoff) continue;
    try {
      unlinkSync(abs);
    } catch (err) {
      deps.logger.info({ stepId, err: String(err) }, 'session gc unlink failed');
      continue;
    }
    stats.orphan += 1;
    stats.reclaimedBytes += size;
  }
  if (stats.orphan > 0) {
    deps.logger.info(
      { orphan: stats.orphan, reclaimedBytes: stats.reclaimedBytes },
      `session gc: ${stats.orphan} orphan, ${stats.reclaimedBytes} bytes reclaimed`,
    );
  }
  return stats;
}
