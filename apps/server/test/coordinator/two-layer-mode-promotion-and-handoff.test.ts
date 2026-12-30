import { oarSessionCreator } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { attachment, message, session, todo, tokenUsage } from '../../src/db/schema.js';
import { oarStreamStoreOf } from '../../src/routes/oar-streams.js';
import { getTodo } from '../../src/runtime/tasks/todo-read.js';
import {
  createCoordinatorDispatchRuntime,
  handleDispatchTask,
} from '../../src/services/coordinator/oar-coordinator-mcp-dispatch.js';
import { handleMessageTask } from '../../src/services/coordinator/oar-coordinator-mcp-task-control.js';
import { settleWakePrompt } from '../../src/services/coordinator/prompts.js';
import { bootServer, insertMachine, postProject } from '../helpers.js';

describe('two-layer mode, lookup->execute promotion, wake weight, and sourceTodoId handoff (#8468)', () => {
  test('2 parallel lookups -> wake weight -> 1 message_task promotion + 1 sourceTodoId handoff', async () => {
    const srv = bootServer();
    let releaseMachine: (() => void) | undefined;
    try {
      const projectId = await postProject(srv.app);
      const machineId = insertMachine(srv, { name: 'runner-1' });
      releaseMachine = srv.machineHub.subscribeMachine(srv.team.id, machineId, () => {});
      const store = oarStreamStoreOf(srv.ctx);
      const deps = {
        db: srv.db,
        teamId: srv.team.id,
        hub: srv.hub,
        user: srv.user,
        store,
        convHub: srv.convHub,
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        sessionId: 'coord-8468',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);

      const lookupA = (await handleDispatchTask(deps, runtime, {
        title: 'Inspect auth token expiry',
        prompt: 'Check where auth token expiry is enforced in apps/server.',
        projectId,
        machineId,
        mode: 'lookup',
      })) as { todoId: string; workerSessionId: string; mode?: string };

      const lookupB = (await handleDispatchTask(deps, runtime, {
        title: 'Audit billing webhook retries',
        prompt: 'Check how billing webhook retries are configured.',
        projectId,
        machineId,
        mode: 'lookup',
      })) as { todoId: string; workerSessionId: string; mode?: string };

      expect(lookupA.mode).toBe('lookup');
      expect(lookupB.mode).toBe('lookup');
      const rowA = srv.db.select().from(todo).where(eq(todo.id, lookupA.todoId)).get();
      const rowB = srv.db.select().from(todo).where(eq(todo.id, lookupB.todoId)).get();
      expect(rowA?.mode).toBe('lookup');
      expect(rowA?.output).toBe('info');
      expect(rowB?.mode).toBe('lookup');
      expect(rowB?.output).toBe('info');

      const now = Date.now();
      srv.db
        .insert(message)
        .values([
          {
            id: 'msg-a-tool-1',
            conversationId: lookupA.workerSessionId,
            role: 'assistant',
            content: { kind: 'toolcall', call: { id: 'tc1', name: 'rg' } },
            createdAt: now - 3000,
          },
          {
            id: 'msg-a-tool-2',
            conversationId: lookupA.workerSessionId,
            role: 'assistant',
            content: { kind: 'toolcall', call: { id: 'tc2', name: 'read_file' } },
            createdAt: now - 2000,
          },
          {
            id: 'msg-a-final',
            conversationId: lookupA.workerSessionId,
            role: 'assistant',
            content: 'Auth token TTL is 15m in apps/server/src/auth/token.ts:42.',
            createdAt: now - 1000,
          },
          {
            id: 'msg-b-tool-1',
            conversationId: lookupB.workerSessionId,
            role: 'assistant',
            content: {
              kind: 'toolcall',
              call: { id: 'tc3', name: 'rg', rawLog: 'RAW_TOOL_NOISE_DO_NOT_INJECT' },
            },
            createdAt: now - 2000,
          },
          {
            id: 'msg-b-final',
            conversationId: lookupB.workerSessionId,
            role: 'assistant',
            content: [
              {
                type: 'text',
                text: 'Billing webhook retries 3 times with exponential backoff in billing/retry.ts:18.',
              },
            ],
            createdAt: now - 1000,
          },
        ])
        .run();

      srv.db
        .insert(tokenUsage)
        .values({
          buildId: lookupA.workerSessionId,
          model: 'openai/gpt-5.4',
          accountId: '',
          input: 4200,
          output: 300,
          cacheRead: 1500,
          cacheWrite: 0,
        })
        .run();

      const artifactId = 'att-b-report';
      srv.db
        .insert(attachment)
        .values({
          id: artifactId,
          teamId: srv.team.id,
          createdBy: oarSessionCreator(lookupB.workerSessionId),
          fileName: 'billing-retry-matrix.html',
          mimeType: 'text/html',
          sizeBytes: 1024,
          sha256: 'a'.repeat(64),
          storageKey: 'test/billing-retry-matrix.html',
          grantId: 'grant-att-1',
          scope: 'deliverable',
          status: 'ready',
          createdAt: now - 500,
        })
        .run();

      const recordA = getTodo({ db: srv.db, user: srv.user }, lookupA.todoId);
      const wakeTextA = settleWakePrompt(srv.db, recordA!);
      expect(wakeTextA).toContain('mode=lookup');
      expect(wakeTextA).toContain('toolCalls=2');
      expect(wakeTextA).toContain('contextTokens=6000');

      srv.db
        .update(session)
        .set({ status: 'warm_idle' })
        .where(eq(session.id, lookupA.workerSessionId))
        .run();
      const promoted = (await handleMessageTask(deps, runtime, {
        taskId: lookupA.todoId,
        mode: 'execute',
        text: 'Extend auth token TTL to 30m and add a regression test.',
      })) as { ok: boolean; taskMode?: string; promotedFrom?: string };
      expect(promoted.ok).toBe(true);
      expect(promoted.taskMode).toBe('execute');
      expect(promoted.promotedFrom).toBe('lookup');
      expect(srv.db.select().from(todo).where(eq(todo.id, lookupA.todoId)).get()?.mode).toBe(
        'execute',
      );

      const handoffB = (await handleDispatchTask(deps, runtime, {
        title: 'Implement jittered billing retries',
        sourceTaskId: lookupB.todoId,
        mode: 'execute',
        prompt: 'Add jitter to the 3x billing webhook retry schedule.',
        projectId,
        machineId,
      })) as { todoId: string; workerSessionId: string; mode?: string };
      expect(handoffB.mode).toBe('execute');
      const rowBAfter = srv.db.select().from(todo).where(eq(todo.id, handoffB.todoId)).get();
      expect(rowBAfter?.sourceTodo).toBe(lookupB.todoId);
      expect(rowBAfter?.mode).toBe('execute');

      const handoffMeta = store.readSessionMetadata(handoffB.workerSessionId);
      expect(handoffMeta?.prompt).toContain(
        'Billing webhook retries 3 times with exponential backoff in billing/retry.ts:18.',
      );
      expect(handoffMeta?.prompt).toContain('billing-retry-matrix.html');
      expect(handoffMeta?.prompt).toContain(`attachment:${artifactId}`);
      expect(handoffMeta?.prompt).toContain(lookupB.todoId);
      expect(handoffMeta?.prompt).toContain(lookupB.workerSessionId);
      expect(handoffMeta?.prompt).not.toContain('RAW_TOOL_NOISE_DO_NOT_INJECT');
      expect(handoffMeta?.grantedAttachmentIds).toContain(artifactId);
    } finally {
      releaseMachine?.();
      srv.dispose();
    }
  });

  test('rejects invalid mode on dispatch_task and message_task', async () => {
    const srv = bootServer();
    let releaseMachine: (() => void) | undefined;
    try {
      const projectId = await postProject(srv.app);
      const machineId = insertMachine(srv, { name: 'runner-1' });
      releaseMachine = srv.machineHub.subscribeMachine(srv.team.id, machineId, () => {});
      const deps = {
        db: srv.db,
        teamId: srv.team.id,
        hub: srv.hub,
        user: srv.user,
        store: oarStreamStoreOf(srv.ctx),
        convHub: srv.convHub,
        machineHub: srv.machineHub,
        secretBox: srv.secretBox,
        sessionId: 'coord-8468-2',
        attachmentsDir: srv.attachmentsDir,
      };
      const runtime = createCoordinatorDispatchRuntime(deps);
      await expect(
        handleDispatchTask(deps, runtime, {
          title: 'Invalid',
          prompt: 'Check',
          projectId,
          machineId,
          mode: 'bogus',
        }),
      ).rejects.toThrow(/mode/i);
    } finally {
      releaseMachine?.();
      srv.dispose();
    }
  });
});
