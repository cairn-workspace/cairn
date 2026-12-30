import { createHash } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { extractPlainMessageText, mermaidFencesOf, replyDiagramFileName } from '@cairn/shared';
import { and, eq, gte, like } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, chiefMessage, chiefThread } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import {
  validateAttachmentUpload,
  writeAttachmentFile,
} from '../../runtime/conversations/attachments.js';
import { artifactScopeKey, currentVersion, recordDesignVersion } from './artifact-versions.js';

export interface ReplyDiagramDeps {
  db: Db;
  attachmentsDir: string;
}

export interface ReplyDiagramScope {
  teamId: string;
  todoId: string | null;
  threadId: string | null;
}

function deliverDiagram(
  deps: ReplyDiagramDeps,
  scope: ReplyDiagramScope,
  source: string,
  createdBy: string,
): boolean {
  const { db } = deps;
  const fileName = replyDiagramFileName(source);
  if (currentVersion(db, artifactScopeKey(scope), fileName) !== undefined) return false;
  const bytes = Buffer.from(`${source}\n`, 'utf8');
  try {
    validateAttachmentUpload(
      { db, teamId: scope.teamId },
      { fileName, mimeType: 'text/plain', size: bytes.length },
    );
  } catch (error) {
    if (error instanceof HttpError) return false;
    throw error;
  }
  const id = newRecordId();
  const storageKey = `${scope.teamId}/${id}.mmd`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const createdAt = nowMs();
  writeAttachmentFile(deps.attachmentsDir, storageKey, bytes);
  try {
    db.transaction(() => {
      db.insert(attachment)
        .values({
          id,
          teamId: scope.teamId,
          todoId: scope.todoId,
          sha256,
          createdBy,
          fileName,
          mimeType: 'text/plain',
          sizeBytes: bytes.length,
          storageKey,
          grantId: newRecordId(),
          scope: 'message',
          status: 'ready',
          createdAt,
        })
        .run();
      recordDesignVersion(db, {
        ...scope,
        fileName,
        attachmentId: id,
        sha256,
        createdBy,
        createdAt,
      });
    });
  } catch (error) {
    rmSync(join(deps.attachmentsDir, storageKey), { force: true });
    throw error;
  }
  return true;
}

export function deliverReplyDiagrams(
  deps: ReplyDiagramDeps,
  scope: ReplyDiagramScope,
  reply: { text: string; createdBy: string },
): number {
  let delivered = 0;
  for (const source of new Set(mermaidFencesOf(reply.text))) {
    if (deliverDiagram(deps, scope, source, reply.createdBy)) delivered += 1;
  }
  return delivered;
}

function diagramReplies(db: Db, where: { threadId?: string; since?: number }) {
  return db
    .select({
      id: chiefMessage.id,
      threadId: chiefMessage.threadId,
      teamId: chiefThread.teamId,
      content: chiefMessage.content,
    })
    .from(chiefMessage)
    .innerJoin(chiefThread, eq(chiefThread.id, chiefMessage.threadId))
    .where(
      and(
        eq(chiefMessage.role, 'assistant'),
        like(chiefMessage.content, '%mermaid%'),
        where.threadId === undefined ? undefined : eq(chiefMessage.threadId, where.threadId),
        where.since === undefined ? undefined : gte(chiefMessage.createdAt, where.since),
      ),
    )
    .all();
}

export function deliverThreadReplyDiagrams(
  deps: ReplyDiagramDeps,
  turn: { threadId: string; since: number; createdBy: string },
): number {
  let delivered = 0;
  for (const row of diagramReplies(deps.db, turn)) {
    delivered += deliverReplyDiagrams(
      deps,
      { teamId: row.teamId, todoId: null, threadId: row.threadId },
      { text: extractPlainMessageText(row.content), createdBy: turn.createdBy },
    );
  }
  return delivered;
}

export function backfillReplyDiagrams(deps: ReplyDiagramDeps): number {
  let delivered = 0;
  for (const row of diagramReplies(deps.db, {})) {
    delivered += deliverReplyDiagrams(
      deps,
      { teamId: row.teamId, todoId: null, threadId: row.threadId },
      { text: extractPlainMessageText(row.content), createdBy: `message:${row.id}` },
    );
  }
  return delivered;
}
