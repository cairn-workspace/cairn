import { describe, expect, it } from 'vitest';
import {
  CUA_DRIVER_TOOL_SPECS,
  isCuaDriverToolName,
  listCuaDriverMachineTools,
} from '../src/machine/desktop/cua-driver-tool-specs.js';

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

  it('exposes start_recording and stop_recording without letting callers choose output_dir', () => {
    expect(isCuaDriverToolName('start_recording')).toBe(true);
    expect(isCuaDriverToolName('stop_recording')).toBe(true);
    const startSpec = CUA_DRIVER_TOOL_SPECS.find((s) => s.name === 'start_recording');
    expect(startSpec).toBeDefined();
    expect(startSpec?.inputSchema).not.toHaveProperty('properties.output_dir');
  });

  it('exposes bring_to_front and foreground_fallback schema while keeping move_cursor hidden', () => {
    expect(isCuaDriverToolName('bring_to_front')).toBe(true);
    expect(isCuaDriverToolName('move_cursor')).toBe(false);
    const clickSpec = CUA_DRIVER_TOOL_SPECS.find((s) => s.name === 'click');
    const runStepsSpec = CUA_DRIVER_TOOL_SPECS.find((s) => s.name === 'run_steps');
    expect(clickSpec?.inputSchema).toHaveProperty('properties.foreground_fallback');
    expect(runStepsSpec?.inputSchema).toHaveProperty('properties.foreground_fallback');
  });
});
