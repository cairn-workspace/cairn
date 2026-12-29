import { MEMORY_INDEX_TITLE } from '../protocol/memory.js';

export const WORKSPACE_MARKERS = {
  memoryIndex: MEMORY_INDEX_TITLE,
  agentsDir: '.agents',
  worktreeInclude: '.worktreeinclude',
  archivedDir: '.archived',
  setupDriftFile: 'cairn-setup-drift.json',
  excludedPathsFile: 'cairn-excluded-paths.json',
  depsHashFile: '.cairn-deps-hash',
  depsTemplateDir: 'deps-template',
  helpersDir: '.cairn-helpers',
} as const;
