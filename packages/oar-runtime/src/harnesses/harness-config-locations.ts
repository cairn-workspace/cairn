import { join } from 'node:path';
import type { HarnessRuntime } from '@cairn/shared';

export type OarHarnessMcpConfigFormat = 'json-mcpServers' | 'toml-mcp_servers' | 'opencode-json';

export interface OarHarnessMcpConfigLocation {
  readonly path: string;
  readonly format: OarHarnessMcpConfigFormat;
  readonly scope: 'global' | 'project';
}

export interface OarHarnessConfigLocations {
  readonly skillDirs: readonly string[];
  readonly mcpConfigPaths: readonly OarHarnessMcpConfigLocation[];
  readonly globalInstructionPaths: readonly string[];
}

export const CANONICAL_GLOBAL_SKILL_DIR = '~/.agents/skills';
export const CANONICAL_PROJECT_SKILL_DIR = '.agents/skills';
export const CANONICAL_GLOBAL_INSTRUCTIONS_PATH = '~/.agents/AGENTS.md';
export const HOME_GLOBAL_INSTRUCTIONS_PATH = '~/AGENTS.md';

export const OAR_HARNESS_CONFIG_LOCATIONS: Readonly<
  Record<HarnessRuntime, OarHarnessConfigLocations>
> = Object.freeze({
  claude: Object.freeze({
    skillDirs: Object.freeze(['~/.claude/skills', '.claude/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.claude.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.claude/CLAUDE.md']),
  }),
  codex: Object.freeze({
    skillDirs: Object.freeze(['~/.codex/skills', '.codex/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.codex/config.toml', format: 'toml-mcp_servers', scope: 'global' }),
      Object.freeze({ path: '.codex/config.toml', format: 'toml-mcp_servers', scope: 'project' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.codex/AGENTS.md']),
  }),
  antigravity: Object.freeze({
    skillDirs: Object.freeze([
      '~/.gemini/antigravity/skills',
      '~/.gemini/skills',
      '.agents/skills',
      '.agent/skills',
    ]),
    mcpConfigPaths: Object.freeze([
      Object.freeze({
        path: '~/.gemini/antigravity/mcp_config.json',
        format: 'json-mcpServers',
        scope: 'global',
      }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.gemini/GEMINI.md', '~/.gemini/AGENTS.md']),
  }),
  devin: Object.freeze({
    skillDirs: Object.freeze(['~/.devin/skills', '.devin/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.devin/mcp.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.devin/mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.devin/AGENTS.md']),
  }),
  opencode: Object.freeze({
    skillDirs: Object.freeze(['~/.config/opencode/skills', '.opencode/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({
        path: '~/.config/opencode/opencode.jsonc',
        format: 'opencode-json',
        scope: 'global',
      }),
      Object.freeze({
        path: '~/.config/opencode/opencode.json',
        format: 'opencode-json',
        scope: 'global',
      }),
      Object.freeze({ path: 'opencode.jsonc', format: 'opencode-json', scope: 'project' }),
      Object.freeze({ path: 'opencode.json', format: 'opencode-json', scope: 'project' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.config/opencode/AGENTS.md']),
  }),
  pi: Object.freeze({
    skillDirs: Object.freeze(['~/.pi/agent/skills', '.pi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.pi/agent/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.pi/agent/AGENTS.md']),
  }),
  cursor: Object.freeze({
    skillDirs: Object.freeze(['~/.cursor/skills', '.cursor/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.cursor/mcp.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.cursor/mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.cursor/AGENTS.md']),
  }),
  kimi: Object.freeze({
    skillDirs: Object.freeze(['~/.kimi/skills', '.kimi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.kimi/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.kimi/AGENTS.md']),
  }),
  grok: Object.freeze({
    skillDirs: Object.freeze(['~/.grok/skills', '.grok/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.grok/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.grok/AGENTS.md']),
  }),
  qwen: Object.freeze({
    skillDirs: Object.freeze(['~/.qwen/skills', '.qwen/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.qwen/settings.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.qwen/AGENTS.md']),
  }),
  qoder: Object.freeze({
    skillDirs: Object.freeze(['~/.qoder/skills', '.qoder/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.qoder/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.qoder/AGENTS.md']),
  }),
  codebuddy: Object.freeze({
    skillDirs: Object.freeze(['~/.codebuddy/skills', '.codebuddy/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.codebuddy/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.codebuddy/AGENTS.md']),
  }),
  factory: Object.freeze({
    skillDirs: Object.freeze(['~/.factory/skills', '.factory/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.factory/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.factory/AGENTS.md']),
  }),
  dsh: Object.freeze({
    skillDirs: Object.freeze(['~/.dsh/skills', '.dsh/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.dsh/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.dsh/AGENTS.md']),
  }),
  muse: Object.freeze({
    skillDirs: Object.freeze(['~/.muse/skills', '.muse/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.muse/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.muse/AGENTS.md']),
  }),
  dim: Object.freeze({
    skillDirs: Object.freeze(['~/.dim/skills', '.dim/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.dim/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.dim/AGENTS.md']),
  }),
  bub: Object.freeze({
    skillDirs: Object.freeze(['~/.bub/skills', '.bub/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.bub/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.bub/AGENTS.md']),
  }),
  'minimax-code': Object.freeze({
    skillDirs: Object.freeze(['~/.minimax/skills', '.minimax/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.minimax/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.minimax/AGENTS.md']),
  }),
  fx: Object.freeze({
    skillDirs: Object.freeze(['~/.fx/skills', '.fx/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.fx/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.fx/AGENTS.md']),
  }),
  vibe: Object.freeze({
    skillDirs: Object.freeze(['~/.vibe/skills', '.vibe/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.vibe/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.vibe/AGENTS.md']),
  }),
  oi: Object.freeze({
    skillDirs: Object.freeze(['~/.oi/skills', '.oi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.oi/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze(['~/.oi/AGENTS.md']),
  }),
  acp: Object.freeze({
    skillDirs: Object.freeze(['~/.cairn/acp/skills', '.cairn/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.cairn/acp/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
    globalInstructionPaths: Object.freeze([]),
  }),
});

export interface LocalSessionSourceRoot {
  readonly source: 'claude' | 'codex' | 'gemini';
  readonly dir: string;
  readonly suffixes: readonly string[];
  readonly requiredDirSegment?: string;
}

export interface LocalSessionSqliteLocations {
  readonly opencodeDbPath: string;
  readonly antigravityDirs: readonly string[];
}

export function localSessionSourceRoots(userHome: string): readonly LocalSessionSourceRoot[] {
  return [
    { source: 'claude', dir: join(userHome, '.claude', 'projects'), suffixes: ['.jsonl'] },
    {
      source: 'codex',
      dir: join(userHome, '.codex', 'sessions'),
      suffixes: ['.jsonl', '.jsonl.zst'],
    },
    {
      source: 'codex',
      dir: join(userHome, '.codex', 'archived_sessions'),
      suffixes: ['.jsonl', '.jsonl.zst'],
    },
    { source: 'gemini', dir: join(userHome, '.gemini', 'chats'), suffixes: ['.jsonl', '.json'] },
    {
      source: 'gemini',
      dir: join(userHome, '.gemini', 'tmp'),
      suffixes: ['.jsonl', '.json'],
      requiredDirSegment: 'chats',
    },
  ];
}

export function localSessionSqliteLocations(userHome: string): LocalSessionSqliteLocations {
  return {
    opencodeDbPath: join(userHome, '.local', 'share', 'opencode', 'opencode.db'),
    antigravityDirs: [
      join(userHome, '.gemini', 'antigravity-cli', 'conversations'),
      join(userHome, '.gemini', 'antigravity-acp', 'conversations'),
    ],
  };
}

export function harnessLoadsNativeGlobalInstructions(runtime: HarnessRuntime): boolean {
  return (OAR_HARNESS_CONFIG_LOCATIONS[runtime]?.globalInstructionPaths.length ?? 0) > 0;
}
