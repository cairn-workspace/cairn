import { describe, expect, it } from 'vitest';
import {
  CHIEF_REMOTE_TOOLS,
  CHIEF_REPLY_TOOLS,
  CHIEF_ROUTER_THREADS_PAGE,
  CHIEF_ROUTER_TOOLS,
  COORDINATOR_MEMORY_REMOTE_TOOLS,
  coordinatorDispatchTaskParamsSchema,
  coordinatorUpdateTodoParamsSchema,
  DISPATCH_TASK_STATUSES,
  DISPATCH_TASK_TOOL,
  GITHUB_LIST_STATES,
  GITHUB_READ_PER_PAGE_MAX,
  GITHUB_WORKFLOW_RUN_STATUSES,
  githubReadToolParamsSchemas,
  machineToolRelayBodySchema,
  machineToolRelayResponseSchema,
  remoteToolDefSchema,
  WORKER_MEMORY_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS_GITHUB,
} from '../src/protocol/chief-tools.js';

const FORBIDDEN_OPENAPI_30_KEYS = [
  'additionalProperties',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
] as const;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function findTool<T extends { readonly name: string }>(tools: readonly T[], name: string): T {
  const found = tools.find((tool) => tool.name === name);
  if (!found) {
    throw new Error(`Expected tool "${name}" to exist`);
  }
  return found;
}

describe('chief-tools constant tables and cross-invariants', () => {
  it('verifies CHIEF_ROUTER_TOOLS ordering, page size interpolation, and replaySafe flags', () => {
    const expectedRouterNames = [
      'open_thread',
      'message_thread',
      'stop_thread',
      'answer_question',
      'threads',
      'needs_you',
    ];
    expect(CHIEF_ROUTER_TOOLS).toHaveLength(6);
    expect(CHIEF_ROUTER_TOOLS.map((tool) => tool.name)).toEqual(expectedRouterNames);

    expect(CHIEF_ROUTER_THREADS_PAGE).toBe(40);
    expect(findTool(CHIEF_ROUTER_TOOLS, 'threads').description).toContain('40');

    const replaySafeRouterNames = CHIEF_ROUTER_TOOLS.filter((tool) => tool.replaySafe === true).map(
      (tool) => tool.name,
    );
    expect(replaySafeRouterNames).toEqual(['threads', 'needs_you']);
  });

  it('verifies CHIEF_REPLY_TOOLS, DISPATCH_TASK_TOOL, DISPATCH_TASK_STATUSES', () => {
    expect(CHIEF_REPLY_TOOLS).toHaveLength(3);
    expect(CHIEF_REPLY_TOOLS.map((tool) => tool.name)).toEqual([
      'suggest_replies',
      'show_diff',
      'show_chart',
    ]);
    for (const replyTool of CHIEF_REPLY_TOOLS) {
      expect(replyTool.replaySafe).not.toBe(true);
    }

    expect(DISPATCH_TASK_TOOL.name).toBe('dispatch_task');
    expect(DISPATCH_TASK_TOOL.replaySafe).not.toBe(true);
    expect(isPlainRecord(DISPATCH_TASK_TOOL.parameters)).toBe(true);
    if (isPlainRecord(DISPATCH_TASK_TOOL.parameters)) {
      expect(DISPATCH_TASK_TOOL.parameters.required).toEqual(['title', 'prompt']);
    }
    expect(DISPATCH_TASK_STATUSES).toEqual(['todo', 'backlog']);
  });

  it('compares WORKER_MEMORY_REMOTE_TOOLS with COORDINATOR_MEMORY_REMOTE_TOOLS and verifies OpenAPI-3.0 sanitization', () => {
    const expectedOrder = [
      'save_memory',
      'update_memory',
      'delete_memory',
      'memories',
      'memory_search',
      'memory_write',
    ];
    expect(WORKER_MEMORY_REMOTE_TOOLS.map((tool) => tool.name)).toEqual(expectedOrder);
    expect(COORDINATOR_MEMORY_REMOTE_TOOLS.map((tool) => tool.name)).toEqual(expectedOrder);

    for (let i = 0; i < expectedOrder.length; i += 1) {
      const workerTool = WORKER_MEMORY_REMOTE_TOOLS[i];
      const coordTool = COORDINATOR_MEMORY_REMOTE_TOOLS[i];
      if (!workerTool || !coordTool) throw new Error(`Missing memory tool at ${i}`);
      expect(workerTool.replaySafe).toBe(true);
      expect(coordTool.replaySafe).toBe(true);
      expect(coordTool.parameters).toEqual(workerTool.parameters);

      if (workerTool.name === 'update_memory') {
        expect(coordTool.description).not.toBe(workerTool.description);
        expect(/[\u4e00-\u9fff]/.test(coordTool.description)).toBe(true);
      } else {
        expect(coordTool.description).toBe(workerTool.description);
      }
    }

    const observedTypes = new Set<string>();
    const inspectOpenApi30Node = (value: unknown): void => {
      if (Array.isArray(value)) {
        for (const item of value) inspectOpenApi30Node(item);
        return;
      }
      if (!isPlainRecord(value)) return;
      for (const forbidden of FORBIDDEN_OPENAPI_30_KEYS) {
        expect(Object.hasOwn(value, forbidden)).toBe(false);
      }
      if (typeof value.type === 'string') {
        expect(value.type).not.toBe('integer');
        observedTypes.add(value.type);
      }
      for (const child of Object.values(value)) inspectOpenApi30Node(child);
    };

    for (const tool of [...WORKER_MEMORY_REMOTE_TOOLS, ...COORDINATOR_MEMORY_REMOTE_TOOLS]) {
      inspectOpenApi30Node(tool.parameters);
    }
    expect(observedTypes.has('number')).toBe(true);
  });

  it('compares WORKER_REMOTE_TOOLS and WORKER_REMOTE_TOOLS_GITHUB and validates remoteToolDefSchema across all groups', () => {
    expect(WORKER_REMOTE_TOOLS).toHaveLength(12);
    expect(WORKER_REMOTE_TOOLS_GITHUB).toHaveLength(12);
    expect(WORKER_REMOTE_TOOLS_GITHUB.map((t) => t.name)).toEqual(
      WORKER_REMOTE_TOOLS.map((t) => t.name),
    );

    const stdMeta = findTool(WORKER_REMOTE_TOOLS, 'set_task_meta').parameters;
    const ghMeta = findTool(WORKER_REMOTE_TOOLS_GITHUB, 'set_task_meta').parameters;
    expect(isPlainRecord(stdMeta) && stdMeta.required).toEqual(['title']);
    expect(isPlainRecord(ghMeta) && ghMeta.required).toBeUndefined();
    if (
      isPlainRecord(stdMeta) &&
      isPlainRecord(stdMeta.properties) &&
      isPlainRecord(ghMeta) &&
      isPlainRecord(ghMeta.properties)
    ) {
      expect(Object.hasOwn(stdMeta.properties, 'tags')).toBe(false);
      expect(Object.hasOwn(ghMeta.properties, 'tags')).toBe(true);
    }

    for (const group of [
      CHIEF_REMOTE_TOOLS,
      CHIEF_ROUTER_TOOLS,
      CHIEF_REPLY_TOOLS,
      WORKER_REMOTE_TOOLS,
      WORKER_REMOTE_TOOLS_GITHUB,
      COORDINATOR_MEMORY_REMOTE_TOOLS,
      WORKER_MEMORY_REMOTE_TOOLS,
      [DISPATCH_TASK_TOOL],
    ]) {
      for (const tool of group) {
        expect(remoteToolDefSchema.safeParse(tool).success).toBe(true);
        expect(tool.name).toMatch(/^[a-z][a-z0-9_]*$/);
        expect(tool.description.trim().length).toBeGreaterThan(0);
      }
    }
  });
});

describe('chief-tools Zod schemas and refinements', () => {
  it('validates machineToolRelayBodySchema and machineToolRelayResponseSchema boundaries', () => {
    expect(
      machineToolRelayBodySchema.safeParse({
        name: 'todos',
        params: { limit: 10 },
        toolCallId: 'a',
      }).success,
    ).toBe(true);
    expect(
      machineToolRelayBodySchema.safeParse({
        name: 'todos',
        params: {},
        toolCallId: 'A_z-9'.repeat(40),
        subagent: true,
      }).success,
    ).toBe(true);
    expect(
      machineToolRelayBodySchema.safeParse({
        name: 'todos',
        params: {},
        toolCallId: '',
      }).success,
    ).toBe(false);
    expect(
      machineToolRelayBodySchema.safeParse({
        name: 'todos',
        params: {},
        toolCallId: 'x'.repeat(201),
      }).success,
    ).toBe(false);
    expect(
      machineToolRelayBodySchema.safeParse({
        name: 'todos',
        params: {},
        toolCallId: 'bad.id',
      }).success,
    ).toBe(false);
    expect(machineToolRelayResponseSchema.safeParse({ text: 'ok' }).success).toBe(true);
  });

  it('validates githubReadToolParamsSchemas across issues, pull_requests, and workflow_runs', () => {
    expect(GITHUB_READ_PER_PAGE_MAX).toEqual({
      issues: 30,
      pull_requests: 30,
      workflow_runs: 20,
    });
    expect(GITHUB_LIST_STATES).toEqual(['open', 'closed', 'all']);
    expect(GITHUB_WORKFLOW_RUN_STATUSES).toHaveLength(14);

    for (const state of GITHUB_LIST_STATES) {
      expect(
        githubReadToolParamsSchemas.issues.safeParse({
          projectId: 'proj_1',
          state,
          page: 1,
          perPage: 10,
        }).success,
      ).toBe(true);
    }
    expect(githubReadToolParamsSchemas.issues.safeParse({ projectId: '' }).success).toBe(false);
    expect(
      githubReadToolParamsSchemas.pull_requests.safeParse({ projectId: 'p1', page: 0 }).success,
    ).toBe(false);
    expect(
      githubReadToolParamsSchemas.pull_requests.safeParse({ projectId: 'p1', perPage: 1.5 })
        .success,
    ).toBe(false);

    for (const status of GITHUB_WORKFLOW_RUN_STATUSES) {
      expect(
        githubReadToolParamsSchemas.workflow_runs.safeParse({
          projectId: 'proj_1',
          branch: 'main',
          status,
        }).success,
      ).toBe(true);
    }
    expect(
      githubReadToolParamsSchemas.workflow_runs.safeParse({
        projectId: 'proj_1',
        branch: '',
      }).success,
    ).toBe(false);
    expect(
      githubReadToolParamsSchemas.workflow_runs.safeParse({
        projectId: 'proj_1',
        branch: 'b'.repeat(256),
      }).success,
    ).toBe(false);
  });

  it('enforces coordinatorDispatchTaskParamsSchema defaults, strictness, and quotes provenance rule', () => {
    const parsed = coordinatorDispatchTaskParamsSchema.safeParse({
      title: '  Audit task ',
      prompt: '  Run check ',
    });
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.status).toBe('todo');
      expect(parsed.data.title).toBe('Audit task');
      expect(parsed.data.prompt).toBe('Run check');
    }

    expect(
      coordinatorDispatchTaskParamsSchema.safeParse({
        title: 'T',
        prompt: 'P',
        extra: 1,
      }).success,
    ).toBe(false);

    expect(
      coordinatorDispatchTaskParamsSchema.safeParse({
        title: 'T',
        prompt: 'P',
        messageIds: ['m1'],
        sourceTodoId: 'td1',
      }).success,
    ).toBe(false);

    const orphanQuotes = coordinatorDispatchTaskParamsSchema.safeParse({
      title: 'T',
      prompt: 'P',
      quotes: ['some quote'],
    });
    expect(orphanQuotes.success).toBe(false);
    if (!orphanQuotes.success) {
      expect(orphanQuotes.error.issues[0]?.message).toBe(
        'pass quotes with messageIds or sourceTodoId',
      );
    }

    expect(
      coordinatorDispatchTaskParamsSchema.safeParse({
        title: 'T',
        prompt: 'P',
        messageIds: ['m1'],
        quotes: ['some quote'],
      }).success,
    ).toBe(true);
    expect(
      coordinatorDispatchTaskParamsSchema.safeParse({
        title: 'T',
        prompt: 'P',
        sourceTodoId: 'todo_1',
        quotes: ['some quote'],
      }).success,
    ).toBe(true);
  });

  it('enforces coordinatorUpdateTodoParamsSchema strictness, add/replace mutual exclusion, and platform enum', () => {
    expect(
      coordinatorUpdateTodoParamsSchema.safeParse({
        todoId: 'todo_1',
        addMessageIds: ['m1', 'm2'],
        platform: 'macos',
      }).success,
    ).toBe(true);
    expect(
      coordinatorUpdateTodoParamsSchema.safeParse({
        todoId: 'todo_1',
        replaceMessageIds: ['m3'],
        platform: 'any',
      }).success,
    ).toBe(true);

    const both = coordinatorUpdateTodoParamsSchema.safeParse({
      todoId: 'todo_1',
      addMessageIds: ['m1'],
      replaceMessageIds: ['m2'],
    });
    expect(both.success).toBe(false);
    if (!both.success) {
      expect(both.error.issues[0]?.message).toBe(
        'pass addMessageIds or replaceMessageIds, not both',
      );
    }

    expect(
      coordinatorUpdateTodoParamsSchema.safeParse({
        todoId: 'todo_1',
        addMessageIds: ['m1', 'm1'],
      }).success,
    ).toBe(false);
    expect(
      coordinatorUpdateTodoParamsSchema.safeParse({
        todoId: 'todo_1',
        platform: 'freebsd',
      }).success,
    ).toBe(false);
    expect(
      coordinatorUpdateTodoParamsSchema.safeParse({
        todoId: 'todo_1',
        unknown: 1,
      }).success,
    ).toBe(false);
  });
});
