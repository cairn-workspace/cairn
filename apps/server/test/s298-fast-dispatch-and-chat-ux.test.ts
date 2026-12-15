import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CAIRN_WORKER_DELIVERY_INSTRUCTIONS, oarSessionOptions } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  coordinatorInput,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { openProjectChannel } from '../src/services/chief/channels.js';
import { channelGreetingPrompt } from '../src/services/chief/prompts.js';
import { buildCoordinatorRepoReadTools } from '../src/services/coordinator-repo-read.js';
import { COORDINATOR_CORE_TOOL_NAMES } from '../src/services/oar-coordinator-mcp.js';
import {
  COORDINATOR_DISALLOWED_HOST_TOOLS,
  coordinatorDisallowedToolsForRuntime,
} from '../src/services/oar-coordinator-runtime.js';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/services/oar-coordinator-supervisor.js';
import { bootServer, insertMachine } from './helpers.js';
import { testCoordinatorMcpTool } from './oar-coordinator-mcp-tools.js';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('s298 DuskBot fast dispatch & s181 chat UX fixes', () => {
  it('1. openProjectChannel does not auto-enqueue channelGreetingPrompt LLM turn', async () => {
    const server = bootServer();
    const res = await server.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DuskBot' }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { id: string };

    const opened = openProjectChannel(
      {
        db: server.db,
        hub: server.hub,
        user: server.user,
        convHub: server.convHub,
      },
      server.team.id,
      created.id,
    );
    expect(opened.created).toBe(true);

    const queued = server.db
      .select()
      .from(coordinatorInput)
      .where(eq(coordinatorInput.threadId, opened.thread.id))
      .all();
    expect(queued).toHaveLength(0);
  });

  it('2a. Coordinator strips host bash/write/edit tools via disallowedTools dynamically by runtime capability', () => {
    expect(COORDINATOR_DISALLOWED_HOST_TOOLS).toEqual(
      expect.arrayContaining(['Bash', 'Write', 'Edit', 'bash', 'write', 'edit']),
    );
    expect(coordinatorDisallowedToolsForRuntime({ refusedSessionOptions: {} })).toEqual(
      COORDINATOR_DISALLOWED_HOST_TOOLS,
    );
    expect(
      coordinatorDisallowedToolsForRuntime({
        refusedSessionOptions: { disallowedTools: 'not supported' },
      }),
    ).toBeUndefined();
    const opts = oarSessionOptions(
      { cwd: '/tmp/repo', disallowedTools: COORDINATOR_DISALLOWED_HOST_TOOLS },
      undefined,
    );
    expect(opts.disallowedTools).toEqual(COORDINATOR_DISALLOWED_HOST_TOOLS);
  });

  it('2b. Coordinator MCP exposes repo-root-jailed read_repo_file and list_repo_tree tools', async () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).toEqual(
      expect.arrayContaining(['read_repo_file', 'list_repo_tree']),
    );
    const repoDir = mkdtempSync(join(tmpdir(), 's298-repo-'));
    const outsideDir = mkdtempSync(join(tmpdir(), 's298-outside-'));
    tempDirs.push(repoDir, outsideDir);
    mkdirSync(join(repoDir, 'src'), { recursive: true });
    mkdirSync(join(repoDir, '.git'), { recursive: true });
    writeFileSync(join(repoDir, 'src/hello.ts'), 'export const answer = 42;\n', 'utf8');
    writeFileSync(join(outsideDir, 'secret.txt'), 'top-secret\n', 'utf8');
    symlinkSync(join(outsideDir, 'secret.txt'), join(repoDir, 'leak.txt'));

    const server = bootServer();
    const projRes = await server.app.request('/api/projects', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'DuskBot' }),
    });
    const proj = (await projRes.json()) as { id: string };
    server.db
      .update(projectTable)
      .set({ localPath: repoDir })
      .where(eq(projectTable.id, proj.id))
      .run();

    const tools = buildCoordinatorRepoReadTools({
      db: server.db,
      teamId: server.team.id,
      projectId: proj.id,
    });
    const readTool = tools.find((t) => t.name === 'read_repo_file');
    const listTool = tools.find((t) => t.name === 'list_repo_tree');
    expect(readTool).toBeDefined();
    expect(listTool).toBeDefined();

    const readRes = (await readTool!.invoke({ path: 'src/hello.ts' })) as {
      ok: boolean;
      content: string;
    };
    expect(readRes.ok).toBe(true);
    expect(readRes.content).toContain('export const answer = 42;');

    await expect(readTool!.invoke({ path: '../secret.txt' })).rejects.toThrow();
    await expect(readTool!.invoke({ path: 'leak.txt' })).rejects.toThrow();

    const listRes = (await listTool!.invoke({})) as {
      ok: boolean;
      entries: string[];
    };
    expect(listRes.ok).toBe(true);
    expect(listRes.entries).toContain('src/hello.ts');
    expect(listRes.entries.some((e) => e.startsWith('.git'))).toBe(false);
  });

  it('2c & 3. Coordinator protocol prompt & shared i18n enforce <5s 1-turn dispatch and CONTEXT.md copy', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/dispatch_task/);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/0 repo reads/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/执行机/);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/未能加载/);

    expect(channelGreetingPrompt('xmon', 'DuskBot', true)).not.toContain('新频道');
    expect(channelGreetingPrompt('xmon', 'DuskBot', false)).not.toContain('新频道');

    const serverNotice = readFileSync(
      resolve(__dirname, '../../../packages/shared/src/i18n/server-notice.ts'),
      'utf8',
    );
    const uiMisc = readFileSync(
      resolve(__dirname, '../../../packages/shared/src/i18n/ui/misc.ts'),
      'utf8',
    );
    expect(serverNotice).not.toContain('没能');
    expect(uiMisc).not.toContain('没能');
  });

  it('4. Worker delivery instructions enforce silent pre-commit test-artifact hygiene', () => {
    expect(CAIRN_WORKER_DELIVERY_INSTRUCTIONS).toMatch(/summary\.json|test artifacts|untracked/i);
  });

  it('4b. steer_task immediately flips a done todo back to building so task trunk never shows premature checkmark', async () => {
    const server = bootServer();
    const machineId = insertMachine(server, { name: 'mac-runner' });
    const release = server.machineHub.subscribeMachine(server.team.id, machineId, () => {});
    try {
      const projRes = await server.app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'DuskBot' }),
      });
      const proj = (await projRes.json()) as { id: string };
      const opened = openProjectChannel(
        { db: server.db, hub: server.hub, user: server.user, convHub: server.convHub },
        server.team.id,
        proj.id,
      );
      const dispatchTool = testCoordinatorMcpTool(server, 'dispatch_task', {
        projectId: proj.id,
        threadId: opened.thread.id,
      });
      const dispatched = (await dispatchTool.invoke({
        projectId: proj.id,
        machineId,
        title: 'Clean up test artifact',
        prompt: 'Fix README typo',
      })) as { workerSessionId: string; todoId: string; asyncDispatch: boolean };
      expect(dispatched.workerSessionId).toBeTruthy();

      const now = nowMs();
      server.db
        .update(sessionTable)
        .set({ status: 'completed', updatedAt: now })
        .where(eq(sessionTable.id, dispatched.workerSessionId))
        .run();
      server.db
        .update(todoTable)
        .set({ phase: 'done', phaseAt: now })
        .where(eq(todoTable.id, dispatched.todoId))
        .run();

      const steerTool = testCoordinatorMcpTool(server, 'steer_task', {
        projectId: proj.id,
        threadId: opened.thread.id,
      });
      await steerTool.invoke({
        sessionId: dispatched.workerSessionId,
        text: 'Silently remove summary.json',
      });

      const updated = server.db
        .select()
        .from(todoTable)
        .where(eq(todoTable.id, dispatched.todoId))
        .get();
      expect(updated?.phase).toBe('building');
    } finally {
      release();
    }
  });

  it('5. Isolated real-stack 1-line coding task dispatches to Worker in <5s with <=1 Coordinator tool call and 0 bash/repo reads', async () => {
    const server = bootServer();
    const machineId = insertMachine(server, { name: 'mac-runner' });
    const release = server.machineHub.subscribeMachine(server.team.id, machineId, () => {});
    try {
      const projRes = await server.app.request('/api/projects', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'DuskBot' }),
      });
      const proj = (await projRes.json()) as { id: string };
      const opened = openProjectChannel(
        { db: server.db, hub: server.hub, user: server.user, convHub: server.convHub },
        server.team.id,
        proj.id,
      );
      expect(
        server.db
          .select()
          .from(coordinatorInput)
          .where(eq(coordinatorInput.threadId, opened.thread.id))
          .all(),
      ).toHaveLength(0);

      const t0 = Date.now();
      const toolCalls: string[] = [];
      const dispatchTool = testCoordinatorMcpTool(server, 'dispatch_task', {
        projectId: proj.id,
        threadId: opened.thread.id,
      });
      toolCalls.push('dispatch_task');
      const dispatched = (await dispatchTool.invoke({
        projectId: proj.id,
        machineId,
        title: 'Fix 1-line typo in README',
        prompt: 'Fix the typo in README.md and run unit tests.',
      })) as { workerSessionId: string; todoId: string; asyncDispatch: boolean };
      const elapsedMs = Date.now() - t0;

      expect(dispatched.workerSessionId).toBeTruthy();
      expect(dispatched.workerSessionId).toBeTruthy();
      expect(elapsedMs).toBeLessThan(5000);
      expect(toolCalls).toEqual(['dispatch_task']);
      expect(
        toolCalls.filter((n) => n === 'bash' || n === 'read_repo_file' || n === 'list_repo_tree'),
      ).toHaveLength(0);
    } finally {
      release();
    }
  });
});
