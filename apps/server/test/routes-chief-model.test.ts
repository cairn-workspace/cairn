import { join } from 'node:path';
import type { MachineCapabilities } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { describe, expect, onTestFinished, test, vi } from 'vitest';
import { chiefThread, machine, provider } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes-oar-streams.js';
import { ensureChief } from '../src/services/chief-store.js';
import { OarCoordinatorSupervisor } from '../src/services/oar-coordinator-supervisor.js';
import { bootServer, insertMachine, req } from './helpers.js';

describe('PUT /api/teams/:id/chief/threads/:tid/model supervisor switching', () => {
  test('forwards resolved runtime and model to supervisor on native, pi, and default reset switches', async () => {
    const s = bootServer({ authToken: null });
    onTestFinished(() => s.dispose());
    const now = Date.now();
    const machineId = insertMachine(s, { name: 'chief-model-runner' });
    const capabilities: MachineCapabilities = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: 6,
      runtimes: [
        {
          runtime: 'codebuddy',
          installState: 'available',
          installable: true,
          authState: 'logged_in',
          models: [{ id: 'hy4flash-free', name: 'HY4 Flash Free' }],
          probedAt: now,
        },
      ],
      accounts: {
        codebuddy: {
          activeAccountId: 'acct-cb',
          accounts: [{ id: 'acct-cb', label: 'CodeBuddy', state: 'signed-in', paused: false }],
        },
      },
    };
    s.db
      .update(machine)
      .set({ online: true, lastSeenAt: now, capabilities })
      .where(eq(machine.id, machineId))
      .run();
    s.db
      .insert(provider)
      .values({
        id: 'prov-relay-acp',
        teamId: s.team.id,
        kind: 'custom',
        providerId: 'relay-acp',
        label: 'Relay ACP',
        baseUrl: 'https://relay-acp.example.test/v1',
        api: 'openai-completions',
        authHeader: true,
        compat: {},
        models: [{ id: 'gpt-custom', name: 'GPT Custom' }],
        createdBy: s.user.id,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const chiefRow = ensureChief(s.svc, s.team.id);
    const threadId = 'thread-chief-model-switch';
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId: chiefRow.id,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Switch test',
        createdAt: now,
        updatedAt: now,
        sessionId: 'sess-1',
        sessionOpenedAt: now,
        activeRun: null,
      })
      .run();

    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      streamsDir: join(s.homeDir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      dataDir: s.dataDir,
      machineHub: s.machineHub,
    });
    vi.spyOn(supervisor, 'hasSession').mockImplementation((tid) => tid === threadId);
    const switchModelOrEffort = vi
      .spyOn(supervisor, 'switchModelOrEffort')
      .mockResolvedValue({ ok: true, mode: 'cold_reopen' });
    s.ctx.oarCoordinatorSupervisor = supervisor;

    const nativeRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      {
        model: { provider: 'codebuddy', modelId: 'hy4flash-free', thinkingLevel: 'high' },
      },
    );
    expect(nativeRes.status).toBe(200);
    expect(await nativeRes.json()).toMatchObject({ switchMode: 'cold_reopen' });
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'codebuddy',
      model: 'codebuddy/hy4flash-free',
      effort: 'high',
    });

    switchModelOrEffort.mockClear();

    const piRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      {
        model: { provider: 'relay-acp', modelId: 'gpt-custom', thinkingLevel: null },
      },
    );
    expect(piRes.status).toBe(200);
    expect(await piRes.json()).toMatchObject({ switchMode: 'cold_reopen' });
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'pi',
      model: 'relay-acp/gpt-custom',
    });

    switchModelOrEffort.mockClear();

    const resetRes = await req(
      s.app,
      'PUT',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/model`,
      { model: null },
    );
    expect(resetRes.status).toBe(200);
    expect(switchModelOrEffort).toHaveBeenCalledWith(threadId, {
      runtime: 'pi',
      model: 'relay-acp/gpt-custom',
    });
  });
});
