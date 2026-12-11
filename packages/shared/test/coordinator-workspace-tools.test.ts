import { describe, expect, test } from 'vitest';
import { COORDINATOR_WORKSPACE_TOOLS } from '../src/protocol/coordinator-workspace.js';

describe('COORDINATOR_WORKSPACE_TOOLS descriptions', () => {
  test('never claim Coordinator workspace tools run on a team computer', () => {
    expect(COORDINATOR_WORKSPACE_TOOLS.length).toBeGreaterThan(0);
    for (const tool of COORDINATOR_WORKSPACE_TOOLS) {
      expect(tool.description).not.toMatch(/team'?s? computer/i);
    }
  });
});
