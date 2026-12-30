import { describe, expect, it } from 'vitest';
import {
  localSessionSourceRoots,
  OAR_HARNESS_CONFIG_LOCATIONS,
} from '../src/harnesses/harness-config-locations.js';

const FORBIDDEN_CONTAINER_RE = /Library\/(?:Group )?Containers(?:\/|$)/i;

describe('macOS TCC App Group / Container isolation guard', () => {
  it('never scans ~/Library/Group Containers or ~/Library/Containers in localSessionSourceRoots', () => {
    const roots = localSessionSourceRoots('/Users/alice');
    expect(roots.length).toBeGreaterThan(0);
    for (const root of roots) {
      expect(root.dir).not.toMatch(FORBIDDEN_CONTAINER_RE);
    }
  });

  it('never configures harness skill, MCP, or instruction paths under macOS app containers', () => {
    for (const [runtime, cfg] of Object.entries(OAR_HARNESS_CONFIG_LOCATIONS)) {
      for (const dir of cfg.skillDirs) {
        expect(dir, `${runtime} skillDir`).not.toMatch(FORBIDDEN_CONTAINER_RE);
      }
      for (const mcp of cfg.mcpConfigPaths) {
        expect(mcp.path, `${runtime} mcpConfigPath`).not.toMatch(FORBIDDEN_CONTAINER_RE);
      }
      for (const instr of cfg.globalInstructionPaths) {
        expect(instr, `${runtime} globalInstructionPath`).not.toMatch(FORBIDDEN_CONTAINER_RE);
      }
    }
  });
});
