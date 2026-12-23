import { describe, expect, test } from 'vitest';
import { MEMORY_INDEX_TITLE, WORKSPACE_MARKERS } from '../src/index.js';

describe('workspace-markers (#6201)', () => {
  test('exposes canonical workspace and memory markers', () => {
    expect(WORKSPACE_MARKERS).toEqual({
      memoryIndex: 'MEMORY.md',
      agentsDir: '.agents',
      worktreeInclude: '.worktreeinclude',
      archivedDir: '.archived',
      setupDriftFile: 'cairn-setup-drift.json',
      excludedPathsFile: 'cairn-excluded-paths.json',
      depsHashFile: '.cairn-deps-hash',
      depsTemplateDir: 'deps-template',
      helpersDir: '.cairn-helpers',
    });
    expect(WORKSPACE_MARKERS.memoryIndex).toBe(MEMORY_INDEX_TITLE);
    const values = Object.values(WORKSPACE_MARKERS);
    expect(new Set(values).size).toBe(values.length);
  });
});
