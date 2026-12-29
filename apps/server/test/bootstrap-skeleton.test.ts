import { gzipSync } from 'node:zlib';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { todo } from '../src/db/schema.js';
import { TASKS_RECENT_MS } from '../src/services/system/owner.js';
import { bootServer, insertMachine, postProject, req } from './helpers.js';

const ETAG_RE = /^W\/"[0-9a-f]{40}"$/;

function makeLargeCapabilities(index: number) {
  const machineTools = Array.from({ length: 48 }, (_, toolIndex) => ({
    name: `tool_${index}_${toolIndex}`,
    description: `Detailed tool description ${index}-${toolIndex} `.repeat(12),
    inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
    ready: true,
  }));
  const mcpServers = Array.from({ length: 40 }, (_, i) => `mcp-server-${index}-${i}-endpoint`);
  const skills = Array.from({ length: 60 }, (_, i) => `workspace-skill-${index}-${i}-capability`);
  return {
    osPlatform: 'darwin' as const,
    arch: 'arm64' as const,
    computerName: `Mac-Studio-${index}`,
    hostname: `mac-studio-${index}.local`,
    mcpServers,
    skills,
    hardware: {
      cpuCores: 16,
      memoryTotalMb: 65536,
      memoryAvailableMb: 32768,
      loadAvg1: 1.2,
      diskFreeMb: 120000,
    },
    runnerProtocolVersion: 42,
    runnerReleaseVersion: '0.1.1533',
    machineTools,
  };
}

describe('GET /api/bootstrap?mode=skeleton and lazy todo/task endpoints', () => {
  test('skeleton mode keeps every unarchived todo, trims heavy fields, stays under 60 KB gzipped, and supports 304', async () => {
    const s = bootServer();
    const projectId = await postProject(s.app, 'Skeleton Perf Project');
    const now = Date.now();

    for (let i = 0; i < 3; i += 1) {
      insertMachine(s, { name: `runner-${i}`, capabilities: makeLargeCapabilities(i) });
    }

    const heavySpec = Array.from(
      { length: 90 },
      (_, idx) => `Requirement line ${idx}: verify deterministic state transition for item ${idx}.`,
    ).join('\n');

    const activeIds: string[] = [];
    const resolvedIds: string[] = [];
    const archivedIds: string[] = [];

    for (let i = 0; i < 15; i += 1) {
      const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: `Active Task ${i}`,
        spec: `${heavySpec}\nUnique active token ${i}-${Math.sin(i + 1)}`,
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      activeIds.push(created.id);
    }

    for (let i = 0; i < 100; i += 1) {
      const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: `Resolved Task ${i}`,
        spec: `${heavySpec}\nUnique resolved token ${i}-${Math.cos(i + 1)}`,
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      resolvedIds.push(created.id);
      const agedPhaseAt = i < 50 ? now - 1000 : now - TASKS_RECENT_MS - 60_000;
      s.db
        .update(todo)
        .set({ phase: 'done', phaseAt: agedPhaseAt })
        .where(eq(todo.id, created.id))
        .run();
    }

    for (let i = 0; i < 90; i += 1) {
      const res = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: `Archived Task ${i}`,
        spec: `${heavySpec}\nUnique archived token ${i}-${Math.tan(i + 1)}`,
      });
      expect(res.status).toBe(201);
      const created = (await res.json()) as { id: string };
      archivedIds.push(created.id);
      s.db
        .update(todo)
        .set({ phase: 'done', archivedAt: now - 5000 })
        .where(eq(todo.id, created.id))
        .run();
    }

    const fullRes = await s.app.request(`/api/bootstrap?teamId=${s.team.id}`);
    expect(fullRes.status).toBe(200);
    const fullText = await fullRes.text();
    const fullGzipBytes = gzipSync(Buffer.from(fullText, 'utf8')).byteLength;

    const skelRes = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=skeleton`);
    expect(skelRes.status).toBe(200);
    const skelEtag = skelRes.headers.get('etag');
    expect(skelEtag).toMatch(ETAG_RE);

    const skelText = await skelRes.text();
    const skelGzipBytes = gzipSync(Buffer.from(skelText, 'utf8')).byteLength;
    expect(skelGzipBytes).toBeLessThan(60 * 1024);
    expect(skelGzipBytes).toBeLessThan(fullGzipBytes);

    const skel = JSON.parse(skelText) as {
      todos: {
        id: string;
        spec: string;
        section: string | null;
        buildHistory: unknown[];
        request?: unknown;
      }[];
      archivedTodos: {
        id: string;
        spec: string;
        section: string | null;
        buildHistory: unknown[];
        request?: unknown;
      }[];
      tasks: {
        entries: { kind: string; id?: string; section: string | null; spec?: string }[];
      };
      machines: {
        id: string;
        name: string;
        capabilities?: {
          osPlatform?: string;
          computerName?: string;
          mcpServers: string[];
          skills: string[];
          machineTools?: unknown[];
        } | null;
      }[];
    };

    expect(skel.archivedTodos.map((t) => t.id).sort()).toEqual([...archivedIds].sort());
    for (const item of skel.archivedTodos) {
      expect(item.spec).toBe('');
      expect(item.buildHistory).toEqual([]);
      expect(item.request).toBeUndefined();
    }
    const unarchivedIds = [...activeIds, ...resolvedIds];
    expect(skel.todos.map((t) => t.id).sort()).toEqual([...unarchivedIds].sort());
    for (const item of skel.todos) {
      expect(item.spec).toBe('');
      expect(item.buildHistory).toEqual([]);
      expect(item.request).toBeUndefined();
    }

    const full = JSON.parse(fullText) as { tasks: { entries: { kind: string; id?: string }[] } };
    const fullTodoTaskIds = full.tasks.entries
      .filter((e) => e.kind === 'todo')
      .map((e) => e.id)
      .sort();
    const skelTodoTasks = skel.tasks.entries.filter((e) => e.kind === 'todo');
    expect(skelTodoTasks.map((e) => e.id).sort()).toEqual(fullTodoTaskIds);
    for (const entry of skelTodoTasks) {
      expect(entry.spec).toBe('');
    }

    expect(skel.machines.length).toBe(3);
    for (const m of skel.machines) {
      expect(m.capabilities?.osPlatform).toBe('darwin');
      expect(m.capabilities?.computerName).toMatch(/^Mac-Studio-/);
      expect(m.capabilities?.mcpServers).toEqual([]);
      expect(m.capabilities?.skills).toEqual([]);
      expect(m.capabilities?.machineTools).toBeUndefined();
    }

    const hit304 = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=skeleton`, {
      headers: { 'if-none-match': skelEtag ?? '' },
    });
    expect(hit304.status).toBe(304);
    expect(await hit304.text()).toBe('');

    const patchRes = await req(s.app, 'PATCH', `/api/todos/${activeIds[0]}`, {
      title: 'Updated Active Task 0',
    });
    expect(patchRes.status).toBe(200);

    const invalidated = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=skeleton`, {
      headers: { 'if-none-match': skelEtag ?? '' },
    });
    expect(invalidated.status).toBe(200);
    expect(invalidated.headers.get('etag')).not.toBe(skelEtag);

    const resolvedRes = await s.app.request(`/api/todos?teamId=${s.team.id}&section=resolved`);
    expect(resolvedRes.status).toBe(200);
    const resolvedList = (await resolvedRes.json()) as { id: string; spec: string }[];
    expect(resolvedList.map((t) => t.id).sort()).toEqual([...resolvedIds].sort());
    expect(resolvedList[0]?.spec).toContain('Requirement line 0');

    const archivedRes = await s.app.request(`/api/todos?teamId=${s.team.id}&archived=1`);
    expect(archivedRes.status).toBe(200);
    const archivedList = (await archivedRes.json()) as { id: string }[];
    expect(archivedList.map((t) => t.id).sort()).toEqual([...archivedIds].sort());

    const activeRes = await s.app.request(`/api/todos?teamId=${s.team.id}&section=active`);
    expect(activeRes.status).toBe(200);
    const activeList = (await activeRes.json()) as { id: string }[];
    expect(activeList.map((t) => t.id).sort()).toEqual([...activeIds].sort());

    const allNonArchivedRes = await s.app.request(`/api/todos?teamId=${s.team.id}`);
    expect(allNonArchivedRes.status).toBe(200);
    const allNonArchived = (await allNonArchivedRes.json()) as { id: string }[];
    const combinedIds = [...activeList.map((t) => t.id), ...resolvedList.map((t) => t.id)].sort();
    expect(combinedIds).toEqual(allNonArchived.map((t) => t.id).sort());
    expect(new Set(combinedIds).size).toBe(allNonArchived.length);

    const badMode = await s.app.request(`/api/bootstrap?teamId=${s.team.id}&mode=bogus`);
    expect(badMode.status).toBe(400);

    const badSection = await s.app.request(`/api/todos?teamId=${s.team.id}&section=bogus`);
    expect(badSection.status).toBe(400);
  });
});
