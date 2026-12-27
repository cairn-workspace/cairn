import { describe, expect, test } from 'vitest';
import type { CoordinatorMcpToolEvent } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { oarStreamStoreOf } from '../src/services/oar/oar-worker-dispatch-context.js';
import { bootServer } from './helpers.js';

describe('onMcpToolCall observer on Coordinator MCP tools', () => {
  test('emits canonical tool name, arguments, result, and isError for ok and failing calls', async () => {
    const s = bootServer();
    try {
      const events: CoordinatorMcpToolEvent[] = [];
      const tools = buildCoordinatorMcpTools({
        db: s.db,
        store: oarStreamStoreOf(s.ctx),
        machineHub: s.machineHub,
        secretBox: s.secretBox,
        teamId: s.team.id,
        sessionId: 'sess-obs-1',
        attachmentsDir: s.attachmentsDir,
        onMcpToolCall: (event) => {
          events.push(event);
        },
      });
      const listTasks = tools.find((tool) => tool.name === 'list_tasks');
      expect(listTasks).toBeDefined();
      const okResult = await listTasks?.invoke({ limit: 5 });
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        name: 'list_tasks',
        arguments: { limit: 5 },
        result: okResult,
        isError: false,
      });

      const inspectTask = tools.find((tool) => tool.name === 'inspect_task');
      expect(inspectTask).toBeDefined();
      await expect(inspectTask?.invoke({ todoId: 'missing-todo-id' })).rejects.toThrow();
      expect(events).toHaveLength(2);
      expect(events[1]).toMatchObject({
        name: 'inspect_task',
        arguments: { todoId: 'missing-todo-id' },
        isError: true,
      });
      expect(typeof events[1]?.result).toBe('string');
    } finally {
      s.dispose();
    }
  });
});
