import { MEMORY_TOOL_CATALOG, TOOL_NAMES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { boundMemoryIndex } from '../src/services/memory/memory.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer, type TestServer } from './helpers.js';

const RETIRED_MEMORY_TOOLS = ['save_memory', 'update_memory', 'delete_memory', 'memories'] as const;

let server: TestServer | null = null;

afterEach(() => {
  server?.dispose();
  server = null;
});

describe('server memory tool SSOT', () => {
  test('buildCoordinatorMcpTools registers memory_search and memory_write verbatim from MEMORY_TOOL_CATALOG', () => {
    const s = bootServer();
    server = s;
    const tools = buildCoordinatorMcpTools({
      secretBox: s.secretBox,
      db: s.db,
      dataDir: s.dataDir,
      attachmentsDir: s.dataDir,
      teamId: s.team.id,
      user: s.user,
      sessionId: 'sess-memory-ssot',
      store: new OarStreamStore({ db: s.db, streamsDir: s.dataDir }),
      machineHub: s.machineHub,
    });

    for (const retired of RETIRED_MEMORY_TOOLS) {
      expect(tools.some((t) => t.name === retired)).toBe(false);
    }

    const search = tools.find((t) => t.name === TOOL_NAMES.memorySearch);
    expect(search?.description).toBe(MEMORY_TOOL_CATALOG.memorySearch.description);
    expect(search?.inputSchema).toEqual(MEMORY_TOOL_CATALOG.memorySearch.inputSchema);

    const write = tools.find((t) => t.name === TOOL_NAMES.memoryWrite);
    expect(write?.description).toBe(MEMORY_TOOL_CATALOG.memoryWrite.description);
    expect(write?.inputSchema).toEqual(MEMORY_TOOL_CATALOG.memoryWrite.inputSchema);
  });

  test('boundMemoryIndex overflow reminder references TOOL_NAMES without retired legacy tool names', () => {
    const oversized = Array.from({ length: 260 }, (_, i) => `- rule line ${i}`).join('\n');
    const bounded = boundMemoryIndex(oversized);
    expect(bounded.omitted).toBeGreaterThan(0);
    expect(bounded.content).toContain(TOOL_NAMES.memorySearch);
    expect(bounded.content).toContain(TOOL_NAMES.memoryWrite);
    for (const retired of RETIRED_MEMORY_TOOLS) {
      expect(new RegExp(`\\b${retired}\\b`).test(bounded.content)).toBe(false);
    }
  });
});
