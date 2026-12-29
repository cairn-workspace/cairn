import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { eq } from 'drizzle-orm';
import { afterAll, describe, expect, test } from 'vitest';
import { attachment as attachmentTable, session as sessionTable } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  SUGGESTED_REPLIES_PROMPT,
} from '../src/prompts/coordinator.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { formatHeldUpdatesSummary } from '../src/services/coordinator/holding-updates-summary.js';
import { ingestNeedsOwnerWorkspaceAttachments } from '../src/services/oar/worker-needs-owner-attachments.js';
import { bootServer } from './helpers.js';

const disposables: (() => void)[] = [];
afterAll(() => {
  for (const dispose of disposables) dispose();
});

describe('Coordinator decision entrypoint & NEEDS_OWNER workspace attachment ingestion', () => {
  test('coordinator prompts and held summary forbid <replies> for owner decisions and needs_input relays', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('call `ask_user`');
    expect(SUGGESTED_REPLIES_PROMPT).toContain('needs_input');
    expect(SUGGESTED_REPLIES_PROMPT).toContain('never use `<replies>` for decisions');

    const held = formatHeldUpdatesSummary({
      reason: 'active_chat_quiet',
      items: [{ todoId: 'todo-1', title: 'Pick layout', group: 'needs_you' }],
    });
    expect(held).toContain('call `ask_user`');
    expect(held).toContain('never append <replies>[...]</replies> for decisions');
  });

  test('ingests workspace prototype.html from file:// and relative paths and rejects path traversal', async () => {
    const srv = await bootServer();
    disposables.push(srv.dispose);
    const workspaceDir = mkdtempSync(join(tmpdir(), 'cairn-needs-owner-ws-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 'cairn-needs-owner-out-'));
    disposables.push(() => {
      rmSync(workspaceDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
    });

    const protoPath = join(workspaceDir, 'prototype.html');
    const htmlContent = '<!doctype html><html><body><h1>Prototype A</h1></body></html>';
    writeFileSync(protoPath, htmlContent, 'utf8');

    const secretPath = join(outsideDir, 'secret.html');
    writeFileSync(secretPath, '<h1>outside</h1>', 'utf8');

    const sessionId = 'sess_needs_owner_1';
    const ts = nowMs();
    srv.db
      .insert(sessionTable)
      .values({
        id: sessionId,
        teamId: srv.team.id,
        kind: 'worker',
        runtime: 'antigravity',
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        createdAt: ts,
        updatedAt: ts,
      })
      .run();

    const rawText = [
      `Preview: [Prototype A](${pathToFileURL(protoPath).href})`,
      `Traversal: ../../etc/passwd and ${pathToFileURL(secretPath).href}`,
      'NEEDS_OWNER: Please pick Option A or Option B.',
    ].join('\n');

    const outcome = ingestNeedsOwnerWorkspaceAttachments(
      { db: srv.db, attachmentsDir: srv.ctx.attachmentsDir },
      {
        sessionId,
        todoId: null,
        threadId: coordinatorThreadRow(
          { db: srv.db, hub: srv.hub, user: srv.user },
          ensureChief({ db: srv.db, hub: srv.hub, user: srv.user }, srv.team.id),
        ).id,
        workspaceDir,
        text: rawText,
      },
    );

    expect(outcome.attachedIds).toHaveLength(1);
    const attId = outcome.attachedIds[0]!;
    expect(outcome.text).toContain(`[Prototype A](attachment:${attId})`);
    expect(outcome.text).not.toContain(pathToFileURL(protoPath).href);
    expect(outcome.text).toContain('../../etc/passwd');
    expect(outcome.text).toContain(pathToFileURL(secretPath).href);

    const row = srv.db.select().from(attachmentTable).where(eq(attachmentTable.id, attId)).get();
    expect(row?.teamId).toBe(srv.team.id);
    expect(row?.fileName).toBe('prototype.html');
    expect(readFileSync(join(srv.ctx.attachmentsDir, row!.storageKey), 'utf8')).toBe(htmlContent);
  });
});
