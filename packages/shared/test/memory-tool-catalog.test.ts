import { describe, expect, it } from 'vitest';
import { TEAM_MEMORY_MAX_CHARS } from '../src/protocol/memory.js';
import {
  COORDINATOR_MEMORY_REMOTE_TOOLS,
  MEMORY_TOOL_CATALOG,
  WORKER_MEMORY_REMOTE_TOOLS,
} from '../src/protocol/memory-tool-catalog.js';
import { TOOL_NAMES } from '../src/protocol/tool-names.js';

describe('memory-tool-catalog', () => {
  it('freezes catalog entries and defines strict input schemas', () => {
    expect(Object.isFrozen(MEMORY_TOOL_CATALOG)).toBe(true);
    expect(Object.isFrozen(MEMORY_TOOL_CATALOG.memorySearch)).toBe(true);
    expect(Object.isFrozen(MEMORY_TOOL_CATALOG.memoryWrite)).toBe(true);
    expect(MEMORY_TOOL_CATALOG.memorySearch.name).toBe(TOOL_NAMES.memorySearch);
    expect(MEMORY_TOOL_CATALOG.memoryWrite.name).toBe(TOOL_NAMES.memoryWrite);
    expect(MEMORY_TOOL_CATALOG.memorySearch.inputSchema.additionalProperties).toBe(false);
    expect(MEMORY_TOOL_CATALOG.memoryWrite.inputSchema.additionalProperties).toBe(false);
    expect(MEMORY_TOOL_CATALOG.memorySearch.inputSchema.required).toEqual([]);
    expect(MEMORY_TOOL_CATALOG.memoryWrite.inputSchema.required).toEqual(['action']);
  });

  it('strips additionalProperties from remote tool definitions and tailors coordinator write copy', () => {
    expect(WORKER_MEMORY_REMOTE_TOOLS.map((tool) => tool.name)).toEqual([
      TOOL_NAMES.memorySearch,
      TOOL_NAMES.memoryWrite,
    ]);
    expect(COORDINATOR_MEMORY_REMOTE_TOOLS.map((tool) => tool.name)).toEqual([
      TOOL_NAMES.memorySearch,
      TOOL_NAMES.memoryWrite,
    ]);

    for (const tool of [...WORKER_MEMORY_REMOTE_TOOLS, ...COORDINATOR_MEMORY_REMOTE_TOOLS]) {
      expect(tool.replaySafe).toBe(true);
      expect(typeof tool.parameters === 'object' && tool.parameters !== null).toBe(true);
      if (typeof tool.parameters === 'object' && tool.parameters !== null) {
        expect('additionalProperties' in tool.parameters).toBe(false);
        expect(Reflect.get(tool.parameters, 'type')).toBe('object');
      }
    }

    const workerWrite = WORKER_MEMORY_REMOTE_TOOLS[1];
    const coordinatorWrite = COORDINATOR_MEMORY_REMOTE_TOOLS[1];
    expect(workerWrite?.description).toBe(MEMORY_TOOL_CATALOG.memoryWrite.description);
    expect(coordinatorWrite?.description).toBe(
      MEMORY_TOOL_CATALOG.memoryWrite.coordinatorDescription,
    );
    expect(coordinatorWrite?.description).toContain(TEAM_MEMORY_MAX_CHARS.toLocaleString('en-US'));
    expect(coordinatorWrite?.description).toContain('scope "global"');
    expect(workerWrite?.description).not.toContain('scope "global"');
  });
});
