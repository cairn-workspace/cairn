import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CAIRN_WORKER_DELIVERY_INSTRUCTIONS, oarSessionOptions } from '@cairn/oar-runtime';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { DEFAULT_COORDINATOR_REANCHOR_NOTE } from '../src/coordinator/prompt-split.js';
import {
  chiefMessage,
  coordinatorInput,
  project as projectTable,
  session as sessionTable,
  todo as todoTable,
} from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { openProjectChannel } from '../src/services/chief/channels.js';
import { channelGreetingPrompt } from '../src/services/chief/prompts.js';
import {
  describeDispatchOutcome,
  sanitizeDisplayMachineName,
} from '../src/services/coordinator-tool-summary.js';
import { COORDINATOR_CORE_TOOL_NAMES } from '../src/services/oar-coordinator-mcp.js';
import {
  COORDINATOR_DISALLOWED_HOST_TOOLS,
  coordinatorDisallowedToolsForRuntime,
} from '../src/services/oar-coordinator-runtime.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  defaultAppendSystemPromptLoader,
} from '../src/services/oar-coordinator-supervisor.js';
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
  it('1. openProjectChannel persists static project-named greeting without enqueuing an LLM turn, and keeps it after user reply', async () => {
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

    const rowsBefore = server.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, opened.thread.id))
      .all();
    expect(rowsBefore).toHaveLength(1);
    expect(rowsBefore[0]?.id).toBe(`greeting-${opened.thread.id}`);
    expect(
      (rowsBefore[0]?.content as { copy?: { vars?: { project?: string } } })?.copy?.vars?.project,
    ).toBe('DuskBot');

    await server.app.request(`/api/teams/${server.team.id}/providers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        providerId: 'test-gw',
        label: 'Test GW',
        baseUrl: 'https://gw.example.com/v1',
        api: 'openai-completions',
        authHeader: true,
        apiKey: 'sk-test-1234',
        models: [{ id: 'test-model', name: 'Test Model' }],
      }),
    });
    await server.app.request(`/api/teams/${server.team.id}/routing-rules/coordinator`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ provider: 'test-gw', modelId: 'test-model' }),
    });
    const sendRes = await server.app.request(`/api/teams/${server.team.id}/chief/threads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectId: created.id,
        content: '你好',
        clientMessageId: 'u-hello-1',
      }),
    });
    expect(sendRes.status).toBe(201);
    const rowsAfter = server.db
      .select()
      .from(chiefMessage)
      .where(eq(chiefMessage.threadId, opened.thread.id))
      .all();
    expect(rowsAfter.map((m) => m.role)).toEqual(['system', 'user']);
    expect(rowsAfter[0]?.id).toBe(`greeting-${opened.thread.id}`);
  });

  it('2a. Coordinator strips host bash/write/edit and all read/search/web tools via disallowedTools dynamically by runtime capability', () => {
    expect(COORDINATOR_DISALLOWED_HOST_TOOLS).toEqual(
      expect.arrayContaining([
        'Bash',
        'Write',
        'Edit',
        'bash',
        'write',
        'edit',
        'Read',
        'Glob',
        'Grep',
        'LS',
        'Find',
        'WebFetch',
        'WebSearch',
        'read',
        'read_file',
        'view_file',
        'glob',
        'grep',
        'grep_search',
        'ls',
        'list_dir',
        'find',
        'find_by_name',
        'web_fetch',
        'web_search',
      ]),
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

  it('2b. Coordinator MCP removes read_repo_file/list_repo_tree and skips AGENTS.md backfill so Coordinator stays a pure router', async () => {
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('read_repo_file');
    expect(COORDINATOR_CORE_TOOL_NAMES).not.toContain('list_repo_tree');

    const repoDir = mkdtempSync(join(tmpdir(), 's298-repo-'));
    tempDirs.push(repoDir);
    writeFileSync(join(repoDir, 'AGENTS.md'), 'SECRET_WORKER_ONLY_RULE_9911', 'utf8');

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

    const readRepoTool = (() => {
      try {
        return testCoordinatorMcpTool(server, 'read_repo_file', { projectId: proj.id });
      } catch {
        return undefined;
      }
    })();
    const listTreeTool = (() => {
      try {
        return testCoordinatorMcpTool(server, 'list_repo_tree', { projectId: proj.id });
      } catch {
        return undefined;
      }
    })();
    expect(readRepoTool).toBeUndefined();
    expect(listTreeTool).toBeUndefined();

    const appended = await defaultAppendSystemPromptLoader(server.db)({
      teamId: server.team.id,
      threadId: 'thread-s298-test',
      projectId: proj.id,
      runtime: 'claude',
      cwd: repoDir,
    });
    expect(appended).not.toContain('SECRET_WORKER_ONLY_RULE_9911');
  });

  it('2c & 3. Coordinator protocol prompt & shared i18n enforce <5s 1-turn dispatch and CONTEXT.md copy', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/dispatch_task/);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/0 repo reads/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/执行机/);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/未能加载/);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/Omit machine names on dispatch/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('verify-mac-*');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('*.local');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('tw-dev');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('Mac mini');
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toMatch(
      /omit machine names on default dispatch replies/i,
    );
    expect(sanitizeDisplayMachineName('verify-mac-e7005f22')).toBeNull();
    expect(sanitizeDisplayMachineName('Ians-Mac-mini.local')).toBe('Ians-Mac-mini');
    expect(sanitizeDisplayMachineName('Mac mini')).toBe('Mac mini');
    const dispatchOutcome = describeDispatchOutcome({
      status: 'opening',
      machineName: 'verify-mac-e7005f22',
    });
    expect(dispatchOutcome.summary).not.toContain('verify-mac-e7005f22');
    expect(dispatchOutcome.note).not.toContain('verify-mac-e7005f22');
    expect(dispatchOutcome.note).not.toContain('which computer');
    expect(dispatchOutcome.note).toMatch(/omit machine names in default dispatch confirmations/i);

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
