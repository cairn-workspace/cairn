import { describe, expect, it } from 'vitest';
import {
  BUILTIN_MANAGED_BROWSER_TOOL_NAMES,
  COORDINATOR_WORKSPACE_TOOL_NAMES,
  OWN_BROWSER_TOOL,
  OWN_COMPUTER_TOOL_NAMES,
  SHOW_CHART_TOOL,
  SHOW_DIFF_TOOL,
  SUBAGENT_TOOL_NAME,
  SUGGEST_REPLIES_TOOL_NAME,
  TOOL_NAMES,
  type ToolName,
} from '../src/index.js';

describe('TOOL_NAMES single-source registry', () => {
  it('assigns unique non-empty snake_case names to every key', () => {
    const entries = Object.entries(TOOL_NAMES);
    expect(entries.length).toBeGreaterThanOrEqual(80);
    const seen = new Set<string>();
    for (const [key, value] of entries) {
      expect(value, `empty value for ${key}`).toMatch(/^[a-z][a-z0-9_]*$/);
      expect(seen.has(value), `duplicate tool name ${value}`).toBe(false);
      seen.add(value);
    }
  });

  it('keeps existing exported tool-name constants derived from TOOL_NAMES', () => {
    const check: ToolName = TOOL_NAMES.dispatchTask;
    expect(check).toBe('dispatch_task');
    expect(SHOW_DIFF_TOOL).toBe(TOOL_NAMES.showDiff);
    expect(SHOW_CHART_TOOL).toBe(TOOL_NAMES.showChart);
    expect(SUGGEST_REPLIES_TOOL_NAME).toBe(TOOL_NAMES.suggestReplies);
    expect(SUBAGENT_TOOL_NAME).toBe(TOOL_NAMES.subagent);
    expect(OWN_BROWSER_TOOL).toBe(TOOL_NAMES.userComputerBrowser);
    expect(OWN_COMPUTER_TOOL_NAMES).toEqual([
      TOOL_NAMES.userComputerShell,
      TOOL_NAMES.userComputerObserve,
      TOOL_NAMES.userComputerAct,
      TOOL_NAMES.userComputerBrowser,
    ]);
    expect(COORDINATOR_WORKSPACE_TOOL_NAMES).toEqual([
      TOOL_NAMES.bash,
      TOOL_NAMES.read,
      TOOL_NAMES.edit,
      TOOL_NAMES.write,
    ]);
    expect([...BUILTIN_MANAGED_BROWSER_TOOL_NAMES]).toEqual([
      TOOL_NAMES.browserNavigate,
      TOOL_NAMES.browserSnapshot,
      TOOL_NAMES.browserAct,
    ]);
  });
});
