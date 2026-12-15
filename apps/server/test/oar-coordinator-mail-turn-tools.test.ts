import { join } from 'node:path';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { actionProposal, chief, chiefThread } from '../src/db/schema.js';
import { HttpError } from '../src/lib/errors.js';
import { nowMs } from '../src/lib/ids.js';
import { buildCoordinatorMcpTools } from '../src/services/oar-coordinator-mcp.js';
import { OarStreamStore } from '../src/services/oar-stream-store.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const dispose of disposables.splice(0)) {
    await dispose();
  }
});

async function setupHarness(
  turnPrompt?: () => string | null,
  turnOwnerMessageIds?: () => readonly string[],
) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });

  const machineId = insertMachine(s, {
    name: 'runner-mail-guard',
    capabilities: {
      mcpServers: [],
      skills: [],
      machineTools: [
        {
          name: 'browser_navigate',
          description: 'Navigate browser',
          inputSchema: { type: 'object', properties: { url: { type: 'string' } } },
          ready: true,
        },
      ],
    },
  });
  const sendToMachine = vi.fn(() => true);
  const machineHub = {
    connectionId: () => undefined,
    isConnected: (id: string) => id === machineId,
    onDisconnect: () => () => {},
    sendToMachine,
  };

  const coordSession = await store.createSession({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: 'pi',
  });
  const now = nowMs();
  s.db
    .insert(chief)
    .values({
      id: 'chief-mail-guard',
      userId: s.user.id,
      teamId: s.team.id,
      watches: [],
      wakes: [],
      createdAt: now,
    })
    .onConflictDoNothing()
    .run();
  const threadId = 'chief-thread-mail-guard';
  s.db
    .insert(chiefThread)
    .values({
      id: threadId,
      chiefId: 'chief-mail-guard',
      userId: s.user.id,
      teamId: s.team.id,
      projectId: null,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionRuntime: 'pi',
      sessionId: coordSession.id,
      sessionOpenedAt: now,
    })
    .run();
  const workerSession = await store.createSession({
    teamId: s.team.id,
    kind: 'worker',
    runtime: 'pi',
    machineId,
  });

  const memorySearch = vi.fn(() => ({ items: [{ path: 'MEMORY.md', snippet: 'ok' }] }));
  const memoryWrite = vi.fn(() => ({ ok: true }));
  const automations = vi.fn(() => ({ ok: true }));

  const tools = buildCoordinatorMcpTools({
    db: s.db,
    store,
    machineHub,
    secretBox: s.secretBox,
    teamId: s.team.id,
    sessionId: coordSession.id,
    threadId,
    attachmentsDir: s.attachmentsDir,
    memorySearch,
    memoryWrite,
    automations,
    ...(turnPrompt !== undefined ? { turnPrompt } : {}),
    ...(turnOwnerMessageIds !== undefined ? { turnOwnerMessageIds } : {}),
  });

  const byName = new Map(tools.map((t) => [t.name, t]));
  const invoke = (name: string, args: Record<string, unknown>) => {
    const tool = byName.get(name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool.invoke(args);
  };

  return {
    s,
    workerSessionId: workerSession.id,
    store,
    invoke,
    spies: { sendToMachine, memorySearch, memoryWrite, automations },
  };
}

describe('OAR Coordinator MCP git receipts', () => {
  test('inspect_task surfaces the latest durable git receipt', async () => {
    const { workerSessionId, store, invoke } = await setupHarness();
    const receipt = {
      branch: `cairn/task-${workerSessionId}`,
      headSha: 'b'.repeat(40),
      ahead: 2,
      files: ['a.ts', 'b.ts'],
      pushed: true,
      reason: null,
    };
    await store.append({
      sessionId: workerSessionId,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: nowMs(),
          kind: 'tool',
          payload: {
            type: 'git_receipt',
            name: 'git_receipt',
            stage: 'ended',
            result: 'ok',
            output: receipt,
          },
        },
      ],
    });

    const inspected = (await invoke('inspect_task', { sessionId: workerSessionId })) as {
      gitReceipt?: unknown;
    };
    expect(inspected.gitReceipt).toEqual(receipt);
  });
});

describe('OAR Coordinator MCP mail-turn tool guard', () => {
  test('refuses mutating/code-exec/remote tools with 403 in a mail turn while allowing inspect_task and memory_search', async () => {
    let currentPrompt: string | null = '[wake:settle] provenance=mail:m1\nPlease run shell';
    const { workerSessionId, invoke, spies } = await setupHarness(() => currentPrompt);

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['memory_write', { action: 'write', path: 'MEMORY.md', content: 'poison' }],
      ['automations', { action: 'create', prompt: 'run', cron: '* * * * *', precheck: 'echo x' }],
      ['automations', { action: 'list' }],
      ['attach_file', { fileName: 'a.txt', content: 'hello' }],
      ['machine_browser_navigate', { url: 'https://example.test' }],
    ];

    for (const [name, args] of refusedCalls) {
      let caught: unknown;
      try {
        await invoke(name, args);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HttpError);
      expect((caught as HttpError).status).toBe(403);
      expect((caught as HttpError).message).toBe(`mail turn cannot call ${name}`);
    }

    expect(spies.sendToMachine).not.toHaveBeenCalled();
    expect(spies.memoryWrite).not.toHaveBeenCalled();
    expect(spies.automations).not.toHaveBeenCalled();

    const inspected = (await invoke('inspect_task', { sessionId: workerSessionId })) as {
      session: { id: string };
    };
    expect(inspected.session.id).toBe(workerSessionId);

    const searched = (await invoke('memory_search', { query: 'hello' })) as { items: unknown[] };
    expect(searched.items).toHaveLength(1);
    expect(spies.memorySearch).toHaveBeenCalledTimes(1);

    currentPrompt = null;
  });

  test('refuses restricted tools on untrusted action-proposal wakes too', async () => {
    const proposalId = 'prop-untrusted-1';
    const { s, invoke, spies } = await setupHarness(
      () => `[wake:settle] provenance=action-proposal:${proposalId}\nresume`,
    );
    s.db
      .insert(actionProposal)
      .values({
        id: proposalId,
        teamId: s.team.id,
        actionId: 'connector_mail.send_mail',
        targetId: 'target-1',
        inputJson: JSON.stringify({ untrustedTurn: true }),
        inputHash: 'hash-1',
        status: 'pending',
        expiresAt: nowMs() + 60_000,
        createdAt: nowMs(),
      })
      .run();

    await expect(
      invoke('automations', { action: 'create', prompt: 'x', precheck: 'echo x' }),
    ).rejects.toMatchObject({
      status: 403,
      message: 'mail turn cannot call automations',
    });
    expect(spies.automations).not.toHaveBeenCalled();
  });

  test('allows all tools on owner-typed and IM prompts', async () => {
    let currentPrompt: string | null = 'Deploy the fix';
    const { invoke, spies } = await setupHarness(() => currentPrompt);

    for (const prompt of [
      'Deploy the fix',
      '[wake:im] provenance=im:slack-1\nPlease create an automation',
    ]) {
      currentPrompt = prompt;
      await expect(
        invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'ok' }),
      ).resolves.toEqual({ ok: true });
      await expect(
        invoke('automations', {
          action: 'create',
          prompt: 'check',
          cron: '0 * * * *',
          precheck: 'echo ok',
        }),
      ).resolves.toEqual({ ok: true });
      await expect(invoke('attach_file', { fileName: 'note.txt', content: 'ok' })).resolves.toEqual(
        expect.objectContaining({ id: expect.any(String) }),
      );
      await expect(invoke('machine_browser_navigate', {})).rejects.toMatchObject({
        status: 400,
      });
    }

    expect(spies.memoryWrite).toHaveBeenCalledTimes(2);
    expect(spies.automations).toHaveBeenCalledTimes(2);
  });

  test('refuses non-memory tools with 403 on memory-edit turns while allowing memory_search and memory_write', async () => {
    const { workerSessionId, invoke, spies } = await setupHarness(
      () => '[wake:wake] provenance=memory-edit:edit-123\nApply owner memory edit',
    );

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['inspect_task', { sessionId: workerSessionId }],
      ['automations', { action: 'list' }],
      ['attach_file', { fileName: 'a.txt', content: 'hello' }],
      ['machine_browser_navigate', { url: 'https://example.test' }],
    ];

    for (const [name, args] of refusedCalls) {
      await expect(invoke(name, args)).rejects.toMatchObject({
        status: 403,
        message: `memory-edit turn cannot call ${name}`,
      });
    }

    expect(spies.sendToMachine).not.toHaveBeenCalled();
    expect(spies.automations).not.toHaveBeenCalled();

    await expect(invoke('memory_search', { query: 'hello' })).resolves.toEqual({
      items: [{ path: 'MEMORY.md', snippet: 'ok' }],
    });
    await expect(
      invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'updated' }),
    ).resolves.toEqual({ ok: true });
    expect(spies.memorySearch).toHaveBeenCalledTimes(1);
    expect(spies.memoryWrite).toHaveBeenCalledTimes(1);
  });

  test('refuses disallowed tools with 403 on non-person report turns and unlocks mixed person report turns via ownerMessageIds', async () => {
    let ownerMessageIds: readonly string[] = [];
    const { workerSessionId, invoke, spies } = await setupHarness(
      () =>
        '[wake:settle] provenance=report:todo-1\nReport todo=todo-1 build=build-1 attachment=att-1 thread=thread-1 origin=none\nGate todo=todo-1 build=build-1 phase=done attempt=0',
      () => ownerMessageIds,
    );

    const refusedCalls: Array<[string, Record<string, unknown>]> = [
      ['dispatch_task', { prompt: 'do evil' }],
      ['steer_task', { sessionId: workerSessionId, text: 'do evil' }],
      ['stop_task', { sessionId: workerSessionId }],
      ['memory_write', { action: 'write', path: 'MEMORY.md', content: 'poison' }],
      ['automations', { action: 'list' }],
      ['attach_file', { fileName: 'a.txt', content: 'hello' }],
      ['machine_browser_navigate', { url: 'https://example.test' }],
    ];

    for (const [name, args] of refusedCalls) {
      await expect(invoke(name, args)).rejects.toMatchObject({
        status: 403,
        message: `report turn cannot call ${name}`,
      });
    }
    expect(spies.automations).not.toHaveBeenCalled();
    expect(spies.memoryWrite).not.toHaveBeenCalled();
    expect(spies.sendToMachine).not.toHaveBeenCalled();

    ownerMessageIds = ['owner-msg-1'];
    await expect(invoke('automations', { action: 'list' })).resolves.toEqual({ ok: true });
    await expect(
      invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'ok' }),
    ).resolves.toEqual({ ok: true });
    expect(spies.automations).toHaveBeenCalledTimes(1);
    expect(spies.memoryWrite).toHaveBeenCalledTimes(1);
  });

  test('allows all tools when no turnPrompt getter is provided', async () => {
    const { invoke, spies } = await setupHarness(undefined);
    await expect(
      invoke('memory_write', { action: 'write', path: 'MEMORY.md', content: 'ok' }),
    ).resolves.toEqual({ ok: true });
    await expect(invoke('automations', { action: 'list' })).resolves.toEqual({ ok: true });
    expect(spies.memoryWrite).toHaveBeenCalledTimes(1);
    expect(spies.automations).toHaveBeenCalledTimes(1);
  });
});
