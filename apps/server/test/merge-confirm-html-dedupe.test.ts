import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  attachmentMime,
  attachOarWorkerFile,
} from '../src/runtime/conversations/agent-attachments.js';
import { mergeCardOf } from '../src/runtime/tasks/merge-confirm.js';
import { board } from './task-merge-harness.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

const HTML_BYTES = Buffer.from('<!doctype html><html><body><h1>Report</h1></body></html>', 'utf8');

describe('merge confirmation card HTML deliverable deduplication and MIME (#9016)', () => {
  test('attachmentMime preserves text/html for .html and .htm deliverables', () => {
    expect(attachmentMime('task-hover-acceptance-report.html', HTML_BYTES)).toBe('text/html');
    expect(attachmentMime('preview.htm', HTML_BYTES)).toBe('text/html');
  });

  test('mergeCardOf deduplicates auto-collected HTML deliverables to the latest report with text/html MIME and respects explicit multi-attachment IDs', async () => {
    const h = await board();
    disposables.push(h.srv.dispose);
    const sessionId = 'sess_box';
    const deps = oarWorkerDispatchOf(h.srv.ctx);

    const preview = attachOarWorkerFile(
      { db: h.srv.db, attachmentsDir: h.srv.attachmentsDir, convHub: h.srv.convHub },
      {
        sessionId: sessionId,
        todoId: h.task().id,
        requestId: 'req-preview-html',
        fileName: 'task-hover-redesign-preview.html',
        contentBase64: HTML_BYTES.toString('base64'),
      },
    );
    const previewRow = h.srv.db
      .select()
      .from(attachmentTable)
      .where(eq(attachmentTable.id, preview.id))
      .get();
    expect(previewRow?.mimeType).toBe('text/html');

    const report = attachOarWorkerFile(
      { db: h.srv.db, attachmentsDir: h.srv.attachmentsDir, convHub: h.srv.convHub },
      {
        sessionId: sessionId,
        todoId: h.task().id,
        requestId: 'req-acceptance-report-html',
        fileName: 'task-hover-acceptance-report.html',
        contentBase64: HTML_BYTES.toString('base64'),
      },
    );

    const baseTs = Date.now();
    h.srv.db
      .update(attachmentTable)
      .set({ createdAt: baseTs - 5000 })
      .where(eq(attachmentTable.id, preview.id))
      .run();
    h.srv.db
      .update(attachmentTable)
      .set({ createdAt: baseTs })
      .where(eq(attachmentTable.id, report.id))
      .run();

    const autoCard = mergeCardOf(deps, {
      sessionId: sessionId,
      question: 'Merge task hover layout changes?',
      locale: 'en',
    });
    expect(autoCard.attachments).toHaveLength(1);
    expect(autoCard.attachments?.[0]).toMatchObject({
      attachmentId: report.id,
      label: 'task-hover-acceptance-report.html',
      mimeType: 'text/html',
    });

    const explicitCard = mergeCardOf(deps, {
      sessionId: sessionId,
      question: 'Merge with both explicit HTML files?',
      locale: 'en',
      attachmentIds: [preview.id, report.id],
    });
    expect(explicitCard.attachments?.map((a) => a.attachmentId)).toEqual([preview.id, report.id]);
    expect(explicitCard.attachments?.every((a) => a.mimeType === 'text/html')).toBe(true);
  });
});
