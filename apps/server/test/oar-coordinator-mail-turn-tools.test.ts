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

async function setupHarness(turnPrompt?: () => string | null) {
  const s = bootServer();
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });

  const machineId = insertMachine(s, { name: 'runner-mail-guard' });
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
  const remoteRunnerProxy = vi.fn(async (req: unknown) => ({ proxied: true, req }));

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
    remoteRunnerProxy,
    ...(turnPrompt !== undefined ? { turnPrompt } : {}),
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
    invoke,
    spies: { sendToMachine, memorySearch, memoryWrite, automations, remoteRunnerProxy },
  };
}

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
      ['cua_driver', { action: 'screenshot' }],
      ['agent_browser', { action: 'open', url: 'https://example.test' }],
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
    expect(spies.remoteRunnerProxy).not.toHaveBeenCalled();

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

  test('allows all tools on owner-typed, IM, report, and memory-edit prompts', async () => {
    let currentPrompt: string | null = 'Deploy the fix';
    const { invoke, spies } = await setupHarness(() => currentPrompt);

    for (const prompt of [
      'Deploy the fix',
      '[wake:im] provenance=im:slack-1\nPlease create an automation',
      '[wake:settle] provenance=report:todo-1\nReport done',
      '[wake:wake] provenance=memory-edit:edit-1\nEdit memory',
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
      await expect(invoke('cua_driver', { action: 'screenshot' })).resolves.toEqual(
        expect.objectContaining({ proxied: true }),
      );
      await expect(
        invoke('agent_browser', { action: 'open', url: 'https://example.test' }),
      ).resolves.toEqual(expect.objectContaining({ proxied: true }));
    }

    expect(spies.memoryWrite).toHaveBeenCalledTimes(4);
    expect(spies.automations).toHaveBeenCalledTimes(4);
    expect(spies.remoteRunnerProxy).toHaveBeenCalledTimes(8);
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
