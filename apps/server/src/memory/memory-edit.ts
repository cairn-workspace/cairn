import {
  chiefMemoryThreadId,
  MEMORY_EDIT_MOVED,
  type MemoryEditBody,
  type MemoryEditReceiptRecord,
  type MemoryEditRecord,
  memoryEditRecordSchema,
  NOTHING_TO_STOP,
  TOOL_NAMES,
  WORKSPACE_MARKERS,
} from '@cairn/shared';
import { and, desc, eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { chiefThread, memoryEdit, type memoryEditReceipt } from '../db/schema.js';
import { HttpError, notFound } from '../lib/errors.js';
import { newRecordId, nowMs } from '../lib/ids.js';
import { wakeCoordinator } from '../services/coordinator/coordinator-context.js';
import type { ChiefDeps } from '../services/coordinator/service.js';
import { enqueueChiefStep, ensureChief } from '../services/coordinator/service.js';
import { assertProjectWritable } from '../services/projects/project-writable.js';
import { coordinatorMemoryOwner } from '../services/providers/routing-rules.js';
import {
  MEMORY_EDIT_CLARIFY_PREFIX,
  memoryEditProvenance,
  memoryEditReceipts,
} from './memory-edit-turns.js';
import { readMemoryDocument } from './memory-files.js';

type Deps = ChiefDeps & { dataDir?: string };
type EditRow = typeof memoryEdit.$inferSelect;
type ReceiptRow = typeof memoryEditReceipt.$inferSelect;

const CONTINUABLE_STATUSES = new Set(['awaiting_input', 'partial']);
const MEMORY_EDIT_THREAD_TITLE = 'Memory edits';

function requireEditRow(db: Db, teamId: string, editId: string): EditRow {
  const row = db
    .select()
    .from(memoryEdit)
    .where(and(eq(memoryEdit.id, editId), eq(memoryEdit.teamId, teamId)))
    .get();
  if (row === undefined) throw notFound(`memory edit ${editId}`);
  return row;
}

function toReceiptRecord(row: ReceiptRow): MemoryEditReceiptRecord {
  const stored = JSON.parse(row.result) as {
    before?: string | null;
    after?: string | null;
  };
  return {
    id: row.id,
    editId: row.editId,
    callId: row.callId,
    tool: row.tool,
    scope: row.scope,
    file: row.file,
    beforeVersion: row.beforeVersion,
    afterVersion: row.afterVersion,
    before: stored.before ?? null,
    after: stored.after ?? null,
    summary: row.summary,
    createdAt: row.createdAt,
  };
}

export function toMemoryEditRecord(db: Db, row: EditRow): MemoryEditRecord {
  return memoryEditRecordSchema.parse({
    id: row.id,
    teamId: row.teamId,
    status: row.status,
    attempt: row.attempt,
    instruction: row.instruction,
    file: row.file,
    projectId: row.projectId,
    reply: row.reply,
    receipts: memoryEditReceipts(db, row.id).map(toReceiptRecord),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  });
}

export function currentMemoryEdit(db: Db, teamId: string): EditRow | undefined {
  return db
    .select()
    .from(memoryEdit)
    .where(eq(memoryEdit.teamId, teamId))
    .orderBy(desc(memoryEdit.createdAt))
    .limit(1)
    .get();
}

function ensureChiefMemoryThread(deps: Deps, chiefRow: ReturnType<typeof ensureChief>) {
  const id = chiefMemoryThreadId(chiefRow.id);
  const existing = deps.db.select().from(chiefThread).where(eq(chiefThread.id, id)).get();
  if (existing !== undefined) return existing;
  const now = nowMs();
  deps.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: chiefRow.userId,
      teamId: chiefRow.teamId,
      projectId: null,
      title: MEMORY_EDIT_THREAD_TITLE,
      createdAt: now,
      updatedAt: now,
      lastTurnAt: null,
      sessionRuntime: 'pi',
      sessionId: '',
      sessionOpenedAt: now,
      pendingSessionResumeAt: null,
      toolDefHashes: {},
      toolResultHashes: {},
      activeRun: null,
    })
    .onConflictDoNothing()
    .run();
  const row = deps.db.select().from(chiefThread).where(eq(chiefThread.id, id)).get();
  if (row === undefined) throw new Error('memory thread missing after insert');
  return row;
}

function receiptsForPrompt(rows: ReceiptRow[]): string {
  return rows
    .map((row) => {
      const at = row.afterVersion ?? row.beforeVersion ?? 'none';
      return `- ${row.tool} ${row.file ?? ''} (scope ${row.scope ?? 'team'}, revision ${at}): ${row.summary}`;
    })
    .join('\n');
}

function readDiskDocument(
  dataDir: string | undefined,
  teamId: string,
  projectId: string | null,
  file: string,
): { content: string } | null {
  if (!dataDir) return null;
  const relPath =
    file === WORKSPACE_MARKERS.memoryIndex
      ? WORKSPACE_MARKERS.memoryIndex
      : file.startsWith('memory/')
        ? file
        : `memory/${file.endsWith('.md') ? file : `${file}.md`}`;
  return readMemoryDocument(dataDir, { teamId, projectId }, relPath);
}

function memoryEditTurnPrompt(
  db: Db,
  dataDir: string | undefined,
  teamId: string,
  row: EditRow,
): string {
  const sections: string[] = [
    "You are editing the owner's memory documents on a dedicated memory-edit turn.",
    'The write criterion in the tool descriptions limits only what you save on your own: when the owner asks on this turn to save or change something, do it.',
    `Only ${TOOL_NAMES.memorySearch} and ${TOOL_NAMES.memoryWrite} are available. Every mutating call needs the document's current baseVersion; read it with ${TOOL_NAMES.memorySearch} first when you do not have a fresh one.`,
    `If the request is ambiguous or unsafe to act on without an answer, reply starting with "${MEMORY_EDIT_CLARIFY_PREFIX}" followed by one short question for the owner, and change nothing else.`,
    'Otherwise reply with one short line naming each document you changed, or explain in one line why nothing needed changing.',
    '',
    '== Team MEMORY.md ==',
    readDiskDocument(dataDir, teamId, null, WORKSPACE_MARKERS.memoryIndex)?.content || '(empty)',
  ];
  if (row.projectId !== null) {
    sections.push('', `== Project ${row.projectId} MEMORY.md ==`);
    sections.push(
      readDiskDocument(dataDir, teamId, row.projectId, WORKSPACE_MARKERS.memoryIndex)?.content ||
        '(empty)',
    );
  }
  if (row.file !== null) {
    const scope = row.projectId ?? 'team';
    sections.push('', `== Focused file ${row.file} (scope ${scope}) ==`);
    sections.push(
      readDiskDocument(dataDir, teamId, row.projectId, row.file)?.content ?? '(not found)',
    );
  }
  const receipts = memoryEditReceipts(db, row.id);
  if (receipts.length > 0) {
    sections.push('', '== Already committed in this edit (do not redo; revisions moved on) ==');
    sections.push(receiptsForPrompt(receipts));
  }
  sections.push('', '== The owner says ==', row.instruction);
  return sections.join('\n');
}

function requireMemoryOwner(deps: Deps, teamId: string): string {
  const agentId = coordinatorMemoryOwner(deps.db, teamId);
  if (agentId === undefined)
    throw new HttpError(409, 'no coordinator routing rule — memory has no store');
  return agentId;
}

export function submitMemoryEdit(
  deps: Deps,
  teamId: string,
  body: MemoryEditBody,
): MemoryEditRecord {
  requireMemoryOwner(deps, teamId);
  const { record, threadId } = deps.db.transaction((tx) => {
    const chiefRow = ensureChief({ ...deps, db: tx }, teamId);
    const thread = ensureChiefMemoryThread({ ...deps, db: tx }, chiefRow);
    const projectId = body.projectId ?? null;
    if (projectId !== null) {
      assertProjectWritable(tx, teamId, projectId);
    }
    const now = nowMs();
    let row: EditRow;
    const continuing = (existing: EditRow): EditRow => {
      if (body.attempt !== undefined && body.attempt !== existing.attempt)
        throw new HttpError(409, `memory edit moved to attempt ${existing.attempt}`);
      const nextProjectId = body.projectId !== undefined ? projectId : existing.projectId;
      if (nextProjectId !== null) {
        assertProjectWritable(tx, teamId, nextProjectId);
      }
      tx.update(memoryEdit)
        .set({
          status: 'working',
          attempt: existing.attempt + 1,
          instruction: body.text,
          reply: null,
          failureReason: null,
          ...(body.file !== undefined ? { file: body.file } : {}),
          ...(body.projectId !== undefined ? { projectId } : {}),
          updatedAt: now,
        })
        .where(eq(memoryEdit.id, existing.id))
        .run();
      return {
        ...existing,
        status: 'working',
        attempt: existing.attempt + 1,
        instruction: body.text,
        file: body.file !== undefined ? body.file : existing.file,
        projectId: nextProjectId,
      };
    };
    if (body.editId !== undefined) {
      const existing = requireEditRow(tx, teamId, body.editId);
      if (!CONTINUABLE_STATUSES.has(existing.status))
        throw new HttpError(409, `memory edit is ${existing.status}`);
      row = continuing(existing);
    } else {
      const latest = tx
        .select()
        .from(memoryEdit)
        .where(eq(memoryEdit.teamId, teamId))
        .orderBy(desc(memoryEdit.createdAt))
        .limit(1)
        .get();
      if (latest?.status === 'working')
        throw new HttpError(409, 'a memory edit is already running');
      if (
        latest !== undefined &&
        CONTINUABLE_STATUSES.has(latest.status) &&
        (latest.projectId ?? null) === projectId
      ) {
        row = continuing(latest);
      } else {
        const id = newRecordId();
        tx.insert(memoryEdit)
          .values({
            id,
            teamId,
            userId: deps.user.id,
            chiefId: chiefRow.id,
            threadId: thread.id,
            stepId: null,
            instruction: body.text,
            file: body.file ?? null,
            projectId,
            status: 'working',
            attempt: 1,
            reply: null,
            failureReason: null,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        const inserted = tx.select().from(memoryEdit).where(eq(memoryEdit.id, id)).get();
        if (inserted === undefined) throw new Error('memory edit missing after insert');
        row = inserted;
      }
    }
    const prompt = memoryEditTurnPrompt(tx, deps.dataDir, teamId, row);
    const stepId = enqueueChiefStep({ ...deps, db: tx, machineHub: undefined }, thread.id, {
      prompt,
      trigger: 'wake',
      provenance: memoryEditProvenance(row.id),
      ownerMessageIds: [],
      turnOrigin: 'woken',
    });
    tx.update(memoryEdit).set({ stepId }).where(eq(memoryEdit.id, row.id)).run();
    return { record: toMemoryEditRecord(tx, { ...row, stepId }), threadId: thread.id };
  });
  deps.machineHub?.wake(teamId);
  wakeCoordinator(threadId);
  return record;
}

export function stopMemoryEdit(
  deps: Deps,
  teamId: string,
  editId: string,
  attempt?: number,
): MemoryEditRecord {
  // Legacy stop tracking is retired, so there is no running executor to
  // signal; only the memory-edit record changes state.
  const record = deps.db.transaction((tx) => {
    const row = requireEditRow(tx, teamId, editId);
    if (attempt !== undefined && attempt !== row.attempt)
      throw new HttpError(409, `memory edit moved to attempt ${row.attempt}`, MEMORY_EDIT_MOVED);
    if (row.status !== 'working' && row.status !== 'awaiting_input')
      throw new HttpError(409, `memory edit is ${row.status}`, NOTHING_TO_STOP);
    const receipts = memoryEditReceipts(tx, row.id);
    const status = receipts.length > 0 ? 'partial' : 'stopped';
    tx.update(memoryEdit)
      .set({ status, failureReason: 'stopped by owner', updatedAt: nowMs() })
      .where(eq(memoryEdit.id, row.id))
      .run();
    return toMemoryEditRecord(tx, { ...row, status });
  });
  return record;
}
