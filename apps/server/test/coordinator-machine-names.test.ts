import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, machine as machineTable, runnerBootstrapJob } from '../src/db/schema.js';
import { coordinatorMachineNames } from '../src/machines/machine-display.js';
import {
  formatMachinesRoutingPromptSection,
  listMachinesHealth,
} from '../src/machines/machine-health.js';
import {
  buildDesensitizedAgentSnapshot,
  resolveCoordinatorRuntimeInfo,
} from '../src/runtime/coordinator/agent-settings-control-plane.js';
import { buildCoordinatorDiagnostics } from '../src/runtime/coordinator/coordinator-diagnostics.js';
import { ensureChief } from '../src/runtime/coordinator/coordinator-store.js';
import { sanitizeDisplayMachineName } from '../src/runtime/coordinator/coordinator-tool-summary.js';
import { captureCoordinatorWakeSnapshot } from '../src/state/schedules/wake-state-snapshot.js';
import { bootServer, insertMachine, seedResearchProject, type TestServer } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

const linuxCaps = (hostname: string) => ({
  mcpServers: [],
  skills: [],
  osPlatform: 'linux' as const,
  hostname,
  osDistribution: 'ubuntu',
  osVersion: '24.04',
});

function seedThread(s: TestServer, id: string): void {
  const chiefRow = ensureChief({ db: s.db, hub: s.hub, user: s.user }, s.team.id);
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: chiefRow.id,
      userId: s.user.id,
      teamId: s.team.id,
      title: 'Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: '',
      sessionOpenedAt: now,
    })
    .run();
}

describe('Coordinator list_machines shows clean names only', () => {
  test('strips the raw hostname, names machines by platform, and keeps an owner alias', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const linuxId = insertMachine(s, { name: 'tw-dev', capabilities: linuxCaps('tw-dev') });
    const macId = insertMachine(s, {
      name: 'Studio-Mac-mini-9.local',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        hostname: 'Studio-Mac-mini-9.local',
        computerName: 'Mac mini',
      },
    });
    const winId = insertMachine(s, {
      name: 'DESKTOP-8K2J9A',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'windows',
        hostname: 'DESKTOP-8K2J9A',
        osVersion: '11',
      },
    });
    const aliasId = insertMachine(s, {
      name: 'Build box',
      capabilities: linuxCaps('ci-runner-17'),
    });

    const listed = (await testCoordinatorMcpTool(s, 'list_machines', {}).invoke({})) as {
      machines: Array<Record<string, unknown>>;
    };
    const byId = new Map(listed.machines.map((m) => [m.id as string, m]));
    expect(byId.get(linuxId)?.name).toBe('Ubuntu 24.04');
    expect(byId.get(macId)?.name).toBe('Mac mini');
    expect(byId.get(winId)?.name).toBe('Windows 11');
    expect(byId.get(aliasId)?.name).toBe('Build box');
    for (const entry of listed.machines) expect(entry).not.toHaveProperty('hostname');
    const wire = JSON.stringify(listed.machines.map(({ id: _id, ...rest }) => rest));
    for (const leak of [
      'tw-dev',
      'Studio-Mac-mini-9',
      'DESKTOP-8K2J9A',
      'ci-runner-17',
      '.local',
    ]) {
      expect(wire).not.toContain(leak);
    }
  });

  test('hides verification runners and internal-tagged runners from the listing and the routing prompt', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const visibleId = insertMachine(s, { name: 'Mac mini' });
    insertMachine(s, { name: 'verify-mac-e7005f22' });
    const taggedId = insertMachine(s, { name: 'ops-helper' });
    s.db
      .update(machineTable)
      .set({ tags: ['internal'], roleNote: 'secret ops role' })
      .where(eq(machineTable.id, taggedId))
      .run();
    s.db
      .update(machineTable)
      .set({ tags: ['macos'], roleNote: 'Primary build host' })
      .where(eq(machineTable.id, visibleId))
      .run();

    const listed = (await testCoordinatorMcpTool(s, 'list_machines', {}).invoke({})) as {
      machines: Array<{ id: string; name: string }>;
    };
    expect(listed.machines.map((m) => m.name)).toEqual(['Mac mini']);
    expect(listMachinesHealth(s.db, s.team.id).machines.map((m) => m.id)).toEqual([visibleId]);

    const prompt = formatMachinesRoutingPromptSection(s.db, s.team.id);
    expect(prompt).toContain('Mac mini');
    expect(prompt).not.toContain('verify-mac');
    expect(prompt).not.toContain('ops-helper');
    expect(prompt).not.toContain('secret ops role');
  });

  test('keeps two machines with the same clean name apart', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    insertMachine(s, { name: 'tw-dev', capabilities: linuxCaps('tw-dev') });
    insertMachine(s, { name: 'tw-ci', capabilities: linuxCaps('tw-ci') });
    const { machines } = listMachinesHealth(s.db, s.team.id);
    expect(machines.map((m) => m.name).sort()).toEqual(['Ubuntu 24.04', 'Ubuntu 24.04 (2)']);
  });

  test('list_tasks computer summaries use the same clean names and skip internal runners', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    insertMachine(s, { name: 'tw-dev', capabilities: linuxCaps('tw-dev') });
    insertMachine(s, { name: 'verify-mac-e7005f22' });
    const listed = (await testCoordinatorMcpTool(s, 'list_tasks', {}).invoke({})) as {
      machines: Array<{ name: string }>;
      summary: string;
    };
    expect(listed.machines.map((m) => m.name)).toEqual(['Ubuntu 24.04']);
    expect(JSON.stringify(listed)).not.toContain('tw-dev');
    expect(JSON.stringify(listed)).not.toContain('verify-mac');
  });

  test('sanitizeDisplayMachineName hides any verify-mac-* runner name', () => {
    expect(sanitizeDisplayMachineName('verify-mac-e7005f22')).toBeNull();
    expect(sanitizeDisplayMachineName('verify-mac-Z9')).toBeNull();
    expect(sanitizeDisplayMachineName('Mac mini')).toBe('Mac mini');
  });
});

describe('Coordinator dispatch_task machine name', () => {
  async function dispatch(args: { machine: boolean }) {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const threadId = `chief-names-${args.machine ? 'explicit' : 'default'}`;
    seedThread(s, threadId);
    const project = seedResearchProject(s.db, s.team.id);
    const machineId = insertMachine(s, { name: 'tw-dev', capabilities: linuxCaps('tw-dev') });
    disposables.push(s.machineHub.subscribeMachine(s.team.id, machineId, () => {}));
    const raw = (await testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: `coord-${threadId}`,
      projectId: project.id,
    }).invoke({
      title: 'Names',
      prompt: 'Run the check',
      projectId: project.id,
      ...(args.machine ? { machineId } : {}),
    })) as Record<string, unknown> & { summary: string; note: string };
    return raw;
  }

  test('a default dispatch omits machineName and does not name the computer in its text', async () => {
    const raw = await dispatch({ machine: false });
    expect(raw.status).toBe('opening');
    expect(raw).not.toHaveProperty('machineName');
    expect(raw.summary).toBe(
      'Started on an online computer; Cairn will report back automatically when it finishes.',
    );
    for (const text of [raw.summary, raw.note]) {
      expect(text).not.toContain('tw-dev');
      expect(text).not.toContain('Ubuntu');
    }
  });

  test('a dispatch that targets a machine names it by its clean display name', async () => {
    const raw = await dispatch({ machine: true });
    expect(raw.machineName).toBe('Ubuntu 24.04');
    expect(raw.summary).toContain('Ubuntu 24.04');
    expect(JSON.stringify(raw.summary)).not.toContain('tw-dev');
  });
});

describe('Coordinator services read machine names from one source', () => {
  test('no Coordinator service calls the owner-facing machineRowDisplayName (the account-switch owner notice excepted)', () => {
    const dir = resolve(__dirname, '../src/runtime/coordinator');
    const offenders = readdirSync(dir)
      .filter((file) => file.endsWith('.ts') && file !== 'coordinator-account-switch.ts')
      .filter((file) => readFileSync(resolve(dir, file), 'utf8').includes('machineRowDisplayName'));
    expect(offenders).toEqual([]);
  });
});

describe('Unreported bootstrap placeholder machines stay hidden across queries', () => {
  function seedPlaceholderAndSiblings(s: TestServer) {
    const now = Date.now();
    const onlineSiblingId = insertMachine(s, { name: 'tw-dev', capabilities: linuxCaps('tw-dev') });
    s.db
      .update(machineTable)
      .set({ online: true, lastSeenAt: now })
      .where(eq(machineTable.id, onlineSiblingId))
      .run();
    const reportedOfflineSiblingId = insertMachine(s, {
      name: 'lab-mac',
      capabilities: {
        mcpServers: [],
        skills: [],
        osPlatform: 'darwin',
        hostname: 'lab-mac.local',
        computerName: 'Lab Mac',
      },
    });
    s.db
      .update(machineTable)
      .set({ online: false, lastSeenAt: now - 60_000 })
      .where(eq(machineTable.id, reportedOfflineSiblingId))
      .run();
    const phantomId = 'machine-bootstrap-phantom';
    s.db
      .insert(machineTable)
      .values({
        id: phantomId,
        teamId: s.team.id,
        name: 'tw-ci',
        online: false,
        lastSeenAt: null,
        kind: 'remote',
        capabilities: linuxCaps('tw-ci'),
      })
      .run();
    s.db
      .insert(runnerBootstrapJob)
      .values({
        id: 'job-phantom',
        teamId: s.team.id,
        peerId: 'peer-phantom',
        peerName: 'tw-ci',
        os: 'linux',
        address: '100.64.0.9',
        loginUser: 'runner',
        status: 'interrupted',
        step: 'enrolling',
        errorKind: 'interrupted',
        message: 'interrupted',
        consentUrl: null,
        machineId: phantomId,
        enrollmentClaimed: false,
        createdAt: now - 5_000,
        updatedAt: now - 5_000,
      })
      .run();
    return { onlineSiblingId, reportedOfflineSiblingId, phantomId };
  }

  test('hides unreported bootstrap placeholder rows from health, names, MCP, settings, diagnostics, wake snapshot, and dispatch selection', async () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const { onlineSiblingId, reportedOfflineSiblingId, phantomId } = seedPlaceholderAndSiblings(s);

    const healthIds = listMachinesHealth(s.db, s.team.id).machines.map((m) => m.id);
    expect(healthIds).toContain(onlineSiblingId);
    expect(healthIds).toContain(reportedOfflineSiblingId);
    expect(healthIds).not.toContain(phantomId);

    const names = coordinatorMachineNames(s.db, s.team.id);
    expect(names.get(onlineSiblingId)).toBe('Ubuntu 24.04');
    expect(names.get(reportedOfflineSiblingId)).toBe('Lab Mac');
    expect(names.has(phantomId)).toBe(false);

    const listed = (await testCoordinatorMcpTool(s, 'list_machines', {}).invoke({})) as {
      machines: Array<{ id: string; name: string }>;
    };
    const listedIds = listed.machines.map((m) => m.id);
    expect(listedIds).toContain(onlineSiblingId);
    expect(listedIds).toContain(reportedOfflineSiblingId);
    expect(listedIds).not.toContain(phantomId);

    const snapshot = buildDesensitizedAgentSnapshot(s.db, s.team.id);
    const snapshotIds = snapshot.machines.map((m) => m.id);
    expect(snapshotIds).toContain(onlineSiblingId);
    expect(snapshotIds).toContain(reportedOfflineSiblingId);
    expect(snapshotIds).not.toContain(phantomId);

    const runtimeInfo = resolveCoordinatorRuntimeInfo(s.db, s.team.id, { machineId: phantomId });
    expect(runtimeInfo.machine).not.toBe('tw-ci');

    const diagnostics = buildCoordinatorDiagnostics(
      { db: s.db, machineHub: s.machineHub },
      s.team.id,
    );
    const diagIds = diagnostics.machines.map((m) => m.id);
    expect(diagIds).toContain(onlineSiblingId);
    expect(diagIds).toContain(reportedOfflineSiblingId);
    expect(diagIds).not.toContain(phantomId);

    const wake = captureCoordinatorWakeSnapshot(s.db, {
      teamId: s.team.id,
      machineHub: s.machineHub,
    });
    const wakeIds = wake.machines.map((m) => m.id);
    expect(wakeIds).toContain(onlineSiblingId);
    expect(wakeIds).toContain(reportedOfflineSiblingId);
    expect(wakeIds).not.toContain(phantomId);

    const threadId = 'chief-phantom-dispatch';
    seedThread(s, threadId);
    const project = seedResearchProject(s.db, s.team.id);
    disposables.push(s.machineHub.subscribeMachine(s.team.id, onlineSiblingId, () => {}));
    const tool = testCoordinatorMcpTool(s, 'dispatch_task', {
      threadId,
      sessionId: `coord-${threadId}`,
      projectId: project.id,
    });
    await expect(
      tool.invoke({
        title: 'Target phantom id',
        prompt: 'Check',
        projectId: project.id,
        machineId: phantomId,
      }),
    ).rejects.toThrow(/not found/);
    await expect(
      tool.invoke({
        title: 'Target phantom name',
        prompt: 'Check',
        projectId: project.id,
        machineId: 'tw-ci',
      }),
    ).rejects.toThrow(/not found/);
  });
});
