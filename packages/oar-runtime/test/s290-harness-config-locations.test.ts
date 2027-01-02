import { type HarnessRuntime, OAR_HARNESS_CATALOG } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  CANONICAL_GLOBAL_INSTRUCTIONS_PATH,
  CANONICAL_GLOBAL_SKILL_DIR,
  CANONICAL_PROJECT_SKILL_DIR,
  HOME_GLOBAL_INSTRUCTIONS_PATH,
  OAR_HARNESS_CONFIG_LOCATIONS,
} from '../src/harnesses/harness-config-locations.js';
import * as oarRuntime from '../src/index.js';

describe('s290 harness config locations', () => {
  it('covers all OAR_HARNESS_CATALOG harnesses in OAR_HARNESS_CONFIG_LOCATIONS', () => {
    const catalogIds = Object.keys(OAR_HARNESS_CATALOG) as HarnessRuntime[];
    expect(catalogIds.length).toBeGreaterThanOrEqual(22);
    for (const id of catalogIds) {
      const loc = OAR_HARNESS_CONFIG_LOCATIONS[id];
      expect(loc, `missing config locations for harness ${id}`).toBeDefined();
      expect(loc.skillDirs.length).toBeGreaterThan(0);
      expect(loc.mcpConfigPaths.length).toBeGreaterThan(0);
      if (id === 'acp') {
        expect(loc.globalInstructionPaths).toEqual([]);
      } else {
        expect(loc.globalInstructionPaths.length).toBeGreaterThan(0);
      }
    }
  });

  it('exports global instruction canonical constants and harness paths', () => {
    expect(CANONICAL_GLOBAL_INSTRUCTIONS_PATH).toBe('~/.agents/AGENTS.md');
    expect(HOME_GLOBAL_INSTRUCTIONS_PATH).toBe('~/AGENTS.md');
    expect((oarRuntime as Record<string, unknown>).CANONICAL_GLOBAL_INSTRUCTIONS_PATH).toBe(
      '~/.agents/AGENTS.md',
    );
    expect((oarRuntime as Record<string, unknown>).HOME_GLOBAL_INSTRUCTIONS_PATH).toBe(
      '~/AGENTS.md',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.claude.globalInstructionPaths).toContain(
      '~/.claude/CLAUDE.md',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.codex.globalInstructionPaths).toContain(
      '~/.codex/AGENTS.md',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.antigravity.globalInstructionPaths).toContain(
      '~/.gemini/GEMINI.md',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.opencode.globalInstructionPaths).toContain(
      '~/.config/opencode/AGENTS.md',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.pi.globalInstructionPaths).toContain(
      '~/.pi/agent/AGENTS.md',
    );
  });

  it('exports CANONICAL_GLOBAL_SKILL_DIR and CANONICAL_PROJECT_SKILL_DIR, includes antigravity ~/.gemini/skills and .agents/skills, and orders opencode jsonc paths before json', () => {
    expect(CANONICAL_GLOBAL_SKILL_DIR).toBe('~/.agents/skills');
    expect((oarRuntime as Record<string, unknown>).CANONICAL_GLOBAL_SKILL_DIR).toBe(
      '~/.agents/skills',
    );
    expect(CANONICAL_PROJECT_SKILL_DIR).toBe('.agents/skills');
    expect((oarRuntime as Record<string, unknown>).CANONICAL_PROJECT_SKILL_DIR).toBe(
      '.agents/skills',
    );
    expect(OAR_HARNESS_CONFIG_LOCATIONS.antigravity.skillDirs).toContain('~/.gemini/skills');
    expect(OAR_HARNESS_CONFIG_LOCATIONS.antigravity.skillDirs).toContain('.agents/skills');

    const opencodePaths = OAR_HARNESS_CONFIG_LOCATIONS.opencode.mcpConfigPaths;
    const globalJsoncIdx = opencodePaths.findIndex(
      (p) =>
        p.path === '~/.config/opencode/opencode.jsonc' &&
        p.format === 'opencode-json' &&
        p.scope === 'global',
    );
    const globalJsonIdx = opencodePaths.findIndex(
      (p) =>
        p.path === '~/.config/opencode/opencode.json' &&
        p.format === 'opencode-json' &&
        p.scope === 'global',
    );
    const projectJsoncIdx = opencodePaths.findIndex(
      (p) => p.path === 'opencode.jsonc' && p.format === 'opencode-json' && p.scope === 'project',
    );
    const projectJsonIdx = opencodePaths.findIndex(
      (p) => p.path === 'opencode.json' && p.format === 'opencode-json' && p.scope === 'project',
    );
    expect(globalJsoncIdx).toBeGreaterThanOrEqual(0);
    expect(globalJsonIdx).toBeGreaterThan(globalJsoncIdx);
    expect(projectJsoncIdx).toBeGreaterThanOrEqual(0);
    expect(projectJsonIdx).toBeGreaterThan(projectJsoncIdx);
  });
});
