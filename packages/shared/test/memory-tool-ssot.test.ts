import { describe, expect, test } from 'vitest';
import {
  CHIEF_REMOTE_TOOLS,
  COORDINATOR_MEMORY_REMOTE_TOOLS,
  MEMORY_TOOL_CATALOG,
  MEMORY_TOOLS,
  TOOL_NAMES,
  WORKER_MEMORY_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS,
  WORKER_REMOTE_TOOLS_GITHUB,
} from '../src/index.js';

const RETIRED_MEMORY_TOOLS = ['save_memory', 'update_memory', 'delete_memory', 'memories'] as const;

describe('memory tool catalog SSOT', () => {
  test('retired legacy memory tool names are absent from TOOL_NAMES, MEMORY_TOOLS, and all remote tool lists', () => {
    const toolNameValues = new Set<string>(Object.values(TOOL_NAMES));
    for (const retired of RETIRED_MEMORY_TOOLS) {
      expect(toolNameValues.has(retired), `TOOL_NAMES still contains ${retired}`).toBe(false);
      expect((MEMORY_TOOLS as readonly string[]).includes(retired)).toBe(false);
    }

    for (const group of [
      WORKER_MEMORY_REMOTE_TOOLS,
      COORDINATOR_MEMORY_REMOTE_TOOLS,
      CHIEF_REMOTE_TOOLS,
      WORKER_REMOTE_TOOLS,
      WORKER_REMOTE_TOOLS_GITHUB,
    ]) {
      for (const retired of RETIRED_MEMORY_TOOLS) {
        expect(
          group.some((t) => t.name === retired),
          `remote tool list still exposes ${retired}`,
        ).toBe(false);
      }
    }
  });

  test('WORKER_MEMORY_REMOTE_TOOLS and COORDINATOR_MEMORY_REMOTE_TOOLS derive strictly from MEMORY_TOOL_CATALOG', () => {
    const expectedSearchParams = {
      type: 'object',
      properties: MEMORY_TOOL_CATALOG.memorySearch.inputSchema.properties,
      required: MEMORY_TOOL_CATALOG.memorySearch.inputSchema.required,
    };
    const expectedWriteParams = {
      type: 'object',
      properties: MEMORY_TOOL_CATALOG.memoryWrite.inputSchema.properties,
      required: MEMORY_TOOL_CATALOG.memoryWrite.inputSchema.required,
    };
    expect(WORKER_MEMORY_REMOTE_TOOLS).toEqual([
      {
        name: MEMORY_TOOL_CATALOG.memorySearch.name,
        description: MEMORY_TOOL_CATALOG.memorySearch.description,
        parameters: expectedSearchParams,
        replaySafe: true,
      },
      {
        name: MEMORY_TOOL_CATALOG.memoryWrite.name,
        description: MEMORY_TOOL_CATALOG.memoryWrite.description,
        parameters: expectedWriteParams,
        replaySafe: true,
      },
    ]);
    expect(COORDINATOR_MEMORY_REMOTE_TOOLS).toEqual([
      {
        name: MEMORY_TOOL_CATALOG.memorySearch.name,
        description: MEMORY_TOOL_CATALOG.memorySearch.description,
        parameters: expectedSearchParams,
        replaySafe: true,
      },
      {
        name: MEMORY_TOOL_CATALOG.memoryWrite.name,
        description: MEMORY_TOOL_CATALOG.memoryWrite.coordinatorDescription,
        parameters: expectedWriteParams,
        replaySafe: true,
      },
    ]);
  });

  test('catalog descriptions never mention retired legacy memory tool names', () => {
    const descriptions = [
      MEMORY_TOOL_CATALOG.memorySearch.description,
      MEMORY_TOOL_CATALOG.memoryWrite.description,
      MEMORY_TOOL_CATALOG.memoryWrite.coordinatorDescription,
    ];
    for (const desc of descriptions) {
      for (const retired of RETIRED_MEMORY_TOOLS) {
        const re = new RegExp(`\\b${retired}\\b`);
        expect(re.test(desc), `description mentions retired tool ${retired}`).toBe(false);
      }
    }
  });
});
