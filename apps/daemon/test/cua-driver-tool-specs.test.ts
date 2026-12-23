import { describe, expect, it } from 'vitest';
import {
  CUA_DRIVER_TOOL_SPECS,
  isCuaDriverToolName,
  listCuaDriverMachineTools,
} from '../src/desktop/cua-driver-tool-specs.js';

describe('cua-driver-tool-specs', () => {
  it('recognizes declared tool names and rejects unknown names', () => {
    expect(CUA_DRIVER_TOOL_SPECS.length).toBeGreaterThan(0);
    expect(isCuaDriverToolName('click')).toBe(true);
    expect(isCuaDriverToolName('nonexistent_tool')).toBe(false);
  });

  it('clones input schemas and attaches unavailableReason when not ready', () => {
    const tools = listCuaDriverMachineTools({ ready: false, unavailableReason: 'missing binary' });
    expect(tools).toHaveLength(CUA_DRIVER_TOOL_SPECS.length);
    expect(tools[0]?.ready).toBe(false);
    expect(tools[0]?.unavailableReason).toBe('missing binary');
    expect(tools[0]?.inputSchema).not.toBe(CUA_DRIVER_TOOL_SPECS[0]?.inputSchema);
  });
});
