import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import {
  machine as machineTable,
  project as projectTable,
  session as sessionTable,
  team as teamTable,
} from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import {
  buildCoordinatorMcpTools,
  COORDINATOR_CORE_TOOL_NAMES,
} from '../src/services/coordinator/oar-coordinator-mcp.js';
import { formatMachinesRoutingPromptSection } from '../src/services/machines/machine-health.js';
import { buildOarAppendSystemPrompt } from '../src/services/oar/oar-control-plane-hooks.js';
import {
  formatTopModelsPromptSection,
  listLiveModelCatalog,
  readTopModels,
  writeTopModels,
} from '../src/services/providers/top-models.js';
import { bootServer, insertMachine } from './helpers.js';

describe('Coordinator list_machines, update_project, and structured role metadata (#6142)', () => {
  const disposables: Array<() => void> = [];
  afterEach(() => {
    for (const dispose of disposables.splice(0)) dispose();
  });

  test('list_machines reports live health, auto-dispatch state, cached projects, roleNote, and tags', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const projRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Core API' }),
    });
    const proj = (await projRes.json()) as { id: string; name: string };
    const m1Id = insertMachine(s, {
      name: 'mac-studio',
      capabilities: {
        hardware: {
          cpuCores: 16,
          memoryTotalMb: 65536,
          memoryAvailableMb: 24576,
          loadAvg1: 1.2,
          diskFreeMb: 120000,
        },
        workspaceDisk: { freeMb: 120000, floorMb: 5120, blocked: false, reclaimed: 0 },
        mcpServers: [],
        skills: [],
      },
    });
    const m2Id = insertMachine(s, { name: 'linux-ci' });
    s.db
      .update(machineTable)
      .set({ online: false, acceptsAutoDispatch: false })
      .where(eq(machineTable.id, m2Id))
      .run();
    s.db
      .insert(teamTable)
      .values({ id: 'other-team', name: 'Other Team', createdAt: Date.now() })
      .run();
    s.db
      .insert(machineTable)
      .values({
        id: 'machine-foreign',
        teamId: 'other-team',
        name: 'foreign-runner',
        online: true,
        kind: 'remote',
        acceptsAutoDispatch: true,
      })
      .run();
    const patchRes = await s.app.request(`/api/machines/${m1Id}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        roleNote: 'Primary macOS build & iOS simulator host',
        tags: ['macos', 'ios', 'MacOS'],
      }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { roleNote?: string | null; tags?: string[] };
    expect(patched.roleNote).toBe('Primary macOS build & iOS simulator host');
    expect(patched.tags).toEqual(['macos', 'ios']);
    const now = Date.now();
    s.db
      .insert(sessionTable)
      .values({
        id: 'sess-warm-1',
        teamId: s.team.id,
        kind: 'worker',
        runtime: 'pi',
        machineId: m1Id,
        projectId: proj.id,
        status: 'active',
        runEpoch: 1,
        nextGlobalSeq: 1,
        epochCursors: {},
        createdAt: now,
        updatedAt: now,
      })
      .run();
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('list_machines');
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('update_project');
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      hub: s.hub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-m',
      threadId: 'chief-m',
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const listMachinesTool = tools.find((t) => t.name === 'list_machines');
    expect(listMachinesTool).toBeDefined();
    expect(listMachinesTool?.alwaysLoad).toBe(false);
    expect(tools.find((t) => t.name === 'update_project')?.alwaysLoad).toBe(false);
    const res = (await listMachinesTool?.invoke({})) as {
      machines: Array<Record<string, unknown>>;
    };
    expect(res.machines.map((m) => m.name)).not.toContain('foreign-runner');
    const studio = res.machines.find((m) => m.id === m1Id) as Record<string, unknown>;
    expect(studio.online).toBe(true);
    expect(studio.acceptsAutoDispatch).toBe(true);
    expect((studio.hardware as { memoryAvailableMb: number }).memoryAvailableMb).toBe(24576);
    expect((studio.hardware as { diskFreeMb: number }).diskFreeMb).toBe(120000);
    expect(studio.cachedProjects).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: proj.id, name: 'Core API' })]),
    );
    expect(studio.roleNote).toBe('Primary macOS build & iOS simulator host');
    expect(studio.tags).toEqual(['macos', 'ios']);
    const filtered = (await listMachinesTool?.invoke({ onlineOnly: true, tag: 'IOS' })) as {
      machines: Array<{ id: string }>;
    };
    expect(filtered.machines.map((m) => m.id)).toEqual([m1Id]);
    const machinesPrompt = formatMachinesRoutingPromptSection(s.db, s.team.id);
    expect(machinesPrompt).toContain('mac-studio');
    expect(machinesPrompt).toContain('Primary macOS build & iOS simulator host');
    expect(machinesPrompt).toContain('macos, ios');
  });

  test('update_project updates regular fields and returns settings link button for restricted fields', async () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    const projRes = await s.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Billing Service' }),
    });
    const proj = (await projRes.json()) as { id: string; name: string };
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      teamId: s.team.id,
      hub: s.hub,
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      store: oarWorkerDispatchOf(s.ctx).store,
      sessionId: 'coord-up',
      threadId: 'chief-up',
      projectId: proj.id,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
    });
    const updateTool = tools.find((t) => t.name === 'update_project');
    expect(updateTool).toBeDefined();
    const okRes = (await updateTool?.invoke({
      description: 'Handles invoicing and payouts',
      instructions: 'Always run pnpm test before shipping',
      shipInstruction: 'Squash merge with English commit subject',
      baseBranch: 'develop',
      maxConcurrent: 4,
    })) as { ok: boolean; project?: { baseBranch: string | null; maxConcurrent: number | null } };
    expect(okRes.ok).toBe(true);
    expect(okRes.project?.baseBranch).toBe('develop');
    expect(okRes.project?.maxConcurrent).toBe(4);
    const persisted = s.db.select().from(projectTable).where(eq(projectTable.id, proj.id)).get();
    expect(persisted?.instructions).toBe('Always run pnpm test before shipping');
    expect(persisted?.shipInstruction).toBe('Squash merge with English commit subject');
    const restrictedRes = (await updateTool?.invoke({
      description: 'Should not apply when mixed',
      landingMode: 'auto',
      repoKind: 'github',
    })) as {
      ok: boolean;
      restricted: boolean;
      restrictedFields: string[];
      settingsUrl: string;
      actionButton: { type: string; label: string; url: string };
    };
    expect(restrictedRes.ok).toBe(false);
    expect(restrictedRes.restricted).toBe(true);
    expect(restrictedRes.restrictedFields).toEqual(
      expect.arrayContaining(['landingMode', 'repoKind']),
    );
    expect(restrictedRes.settingsUrl).toBe(`/app/project/${proj.id}/settings`);
    expect(restrictedRes.actionButton).toEqual(
      expect.objectContaining({ type: 'link', url: `/app/project/${proj.id}/settings` }),
    );
    const after = s.db.select().from(projectTable).where(eq(projectTable.id, proj.id)).get();
    expect(after?.description).toBe('Handles invoicing and payouts');
  });

  test('persists top-model roleNote/tags and injects routing notes into Coordinator but not Worker fleet view', () => {
    const s = bootServer({});
    disposables.push(() => s.dispose());
    writeTopModels(s.db, s.team.id, [
      {
        provider: 'claude-code',
        modelId: 'claude-opus-4-6',
        thinkingLevel: 'high',
        roleNote: 'Deep architecture and security review',
        tags: ['architecture', 'review', 'Review'],
      },
    ]);
    const readBack = readTopModels(s.db, s.team.id);
    expect(readBack.models?.[0]?.roleNote).toBe('Deep architecture and security review');
    expect(readBack.models?.[0]?.tags).toEqual(['architecture', 'review']);
    const catalog = listLiveModelCatalog(s.db, s.team.id);
    expect(catalog.topModels[0]).toEqual(
      expect.objectContaining({
        ref: 'claude-code/claude-opus-4-6',
        roleNote: 'Deep architecture and security review',
        tags: ['architecture', 'review'],
      }),
    );
    const coordModelsPrompt = formatTopModelsPromptSection(s.db, s.team.id, {
      includeRoleMetadata: true,
    });
    expect(coordModelsPrompt).toContain('Deep architecture and security review');
    expect(coordModelsPrompt).toContain('architecture');
    const workerBuilt = buildOarAppendSystemPrompt(s.db, {
      teamId: s.team.id,
      agentId: null,
      projectId: null,
      helperPolicy: 'inherit',
    });
    expect(workerBuilt.appendSystemPrompt ?? '').not.toContain('## Execution Machines');
  });
});
