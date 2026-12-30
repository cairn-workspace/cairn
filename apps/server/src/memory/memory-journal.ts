import { redactSecrets, type StreamRecord, stripWorkerHandBackLines } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { session, todo } from '../db/schema.js';
import { nowMs } from '../lib/ids.js';
import type { OarStreamStore } from '../services/oar/oar-stream-store.js';
import type { MemoryScope } from './memory-file-layout.js';
import { appendMemoryJournal, readMemoryDocument } from './memory-files.js';

const WORKER_CLOSE_JOURNAL_REPORT_BYTES = 2 * 1024;

export interface WorkerCloseJournalDeps {
  db: Db;
  dataDir: string;
  store: Pick<OarStreamStore, 'read' | 'readSessionMetadata'> &
    Partial<Pick<OarStreamStore, 'readAll'>>;
}

function boundedBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length <= maxBytes) return text;
  const prefix = Buffer.byteLength('…', 'utf8');
  let end = Math.max(0, maxBytes - prefix);
  while (end > 0 && ((bytes[bytes.length - end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `…${bytes.subarray(Math.max(0, bytes.length - end)).toString('utf8')}`;
}

function assistantText(records: readonly StreamRecord[]): string {
  return stripWorkerHandBackLines(
    records
      .filter((record) => record.kind === 'assistant')
      .map((record) => {
        const payload = record.payload as { text?: unknown };
        return typeof payload.text === 'string' ? payload.text : '';
      })
      .join('')
      .trim(),
  );
}

function failureText(records: readonly StreamRecord[]): string {
  const error = [...records].reverse().find((record) => record.kind === 'error');
  if (error !== undefined) {
    const payload = error.payload as { reason?: unknown; event?: unknown };
    for (const candidate of [payload.reason, payload.event]) {
      if (typeof candidate === 'string' && candidate.trim() !== '') return candidate.trim();
    }
  }
  return assistantText(records);
}

async function workerRecords(
  deps: WorkerCloseJournalDeps,
  sessionId: string,
): Promise<StreamRecord[]> {
  if (typeof deps.store.readAll === 'function') return deps.store.readAll(sessionId);
  const page = await deps.store.read({ sessionId, viewKind: 'worker', limit: 1000 });
  return page.records;
}

function journalMarker(sessionId: string): string {
  return `<!-- cairn:worker-close sessionId=${sessionId} -->`;
}

function utcMonthAndDay(at: number): { month: string; headingDay: string } {
  const date = new Date(at);
  const month = date.toISOString().slice(0, 7);
  const headingDay = date.toISOString().slice(0, 16).replace('T', ' ');
  return { month, headingDay };
}

export async function appendWorkerCloseJournal(
  deps: WorkerCloseJournalDeps,
  sessionId: string,
): Promise<{ path: string; version: string; appended: boolean; duplicate: boolean }> {
  const row = deps.db.select().from(session).where(eq(session.id, sessionId)).get();
  if (row === undefined) throw new Error(`unknown OAR session ${sessionId}`);
  if (
    row.kind !== 'worker' ||
    (row.status !== 'completed' && row.status !== 'failed' && row.status !== 'disposed')
  ) {
    throw new Error(`worker session ${sessionId} is not closed`);
  }
  const task = deps.db.select().from(todo).where(eq(todo.latestBuildId, sessionId)).get();
  const metadata = deps.store.readSessionMetadata(sessionId);
  const projectId = task?.projectId ?? metadata?.projectId ?? null;
  const scope: MemoryScope = { teamId: row.teamId, projectId };
  const closedAt = row.closedAt ?? row.updatedAt ?? nowMs();
  const { month, headingDay } = utcMonthAndDay(closedAt);
  const relPath = `journal/${month}.md`;
  const existing = readMemoryDocument(deps.dataDir, scope, relPath);
  const marker = journalMarker(sessionId);
  if (existing?.content.includes(marker) === true) {
    return {
      path: relPath,
      version: existing.sha256,
      appended: false,
      duplicate: true,
    };
  }
  const records = await workerRecords(deps, sessionId);
  const rawReport = row.status === 'failed' ? failureText(records) : assistantText(records);
  const redacted = redactSecrets(rawReport);
  const report = boundedBytes(String(redacted.value).trim(), WORKER_CLOSE_JOURNAL_REPORT_BYTES);
  const lines = [
    `## ${headingDay} UTC — worker ${sessionId}`,
    marker,
    `- task: ${task === undefined ? 'unlinked' : `${task.id} ${String(redactSecrets(task.title).value).replace(/[\r\n]+/g, ' ')}`}`,
    `- project: ${projectId ?? 'team'}`,
    `- status: ${row.status}`,
    `- close: ${new Date(closedAt).toISOString()}`,
  ];
  if (report !== '') lines.push('- report:', '', report);
  const written = appendMemoryJournal(deps, {
    scope,
    month,
    entry: lines.join('\n'),
    actor: 'worker',
  });
  return {
    path: relPath,
    version: written.document.sha256,
    appended: true,
    duplicate: false,
  };
}
