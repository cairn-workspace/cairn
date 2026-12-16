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
}

export const CANONICAL_GLOBAL_SKILL_DIR = '~/.agents/skills';

export const OAR_HARNESS_CONFIG_LOCATIONS: Readonly<
  Record<HarnessRuntime, OarHarnessConfigLocations>
> = Object.freeze({
  claude: Object.freeze({
    skillDirs: Object.freeze(['~/.claude/skills', '.claude/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.claude.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
  }),
  codex: Object.freeze({
    skillDirs: Object.freeze(['~/.codex/skills', '.codex/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.codex/config.toml', format: 'toml-mcp_servers', scope: 'global' }),
      Object.freeze({ path: '.codex/config.toml', format: 'toml-mcp_servers', scope: 'project' }),
    ]),
  }),
  antigravity: Object.freeze({
    skillDirs: Object.freeze(['~/.gemini/antigravity/skills', '~/.gemini/skills', '.agent/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({
        path: '~/.gemini/antigravity/mcp_config.json',
        format: 'json-mcpServers',
        scope: 'global',
      }),
    ]),
  }),
  devin: Object.freeze({
    skillDirs: Object.freeze(['~/.devin/skills', '.devin/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.devin/mcp.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.devin/mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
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
  }),
  pi: Object.freeze({
    skillDirs: Object.freeze(['~/.pi/agent/skills', '.pi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.pi/agent/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  cursor: Object.freeze({
    skillDirs: Object.freeze(['~/.cursor/skills', '.cursor/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.cursor/mcp.json', format: 'json-mcpServers', scope: 'global' }),
      Object.freeze({ path: '.cursor/mcp.json', format: 'json-mcpServers', scope: 'project' }),
    ]),
  }),
  kimi: Object.freeze({
    skillDirs: Object.freeze(['~/.kimi/skills', '.kimi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.kimi/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  grok: Object.freeze({
    skillDirs: Object.freeze(['~/.grok/skills', '.grok/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.grok/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  qwen: Object.freeze({
    skillDirs: Object.freeze(['~/.qwen/skills', '.qwen/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.qwen/settings.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  qoder: Object.freeze({
    skillDirs: Object.freeze(['~/.qoder/skills', '.qoder/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.qoder/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  codebuddy: Object.freeze({
    skillDirs: Object.freeze(['~/.codebuddy/skills', '.codebuddy/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.codebuddy/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  factory: Object.freeze({
    skillDirs: Object.freeze(['~/.factory/skills', '.factory/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.factory/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  bottega: Object.freeze({
    skillDirs: Object.freeze(['~/.bottega/skills', '.bottega/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.bottega/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  dsh: Object.freeze({
    skillDirs: Object.freeze(['~/.dsh/skills', '.dsh/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.dsh/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  muse: Object.freeze({
    skillDirs: Object.freeze(['~/.muse/skills', '.muse/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.muse/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  morph: Object.freeze({
    skillDirs: Object.freeze(['~/.morph/skills', '.morph/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.morph/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  cybion: Object.freeze({
    skillDirs: Object.freeze(['~/.cybion/skills', '.cybion/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.cybion/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  dim: Object.freeze({
    skillDirs: Object.freeze(['~/.dim/skills', '.dim/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.dim/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  bub: Object.freeze({
    skillDirs: Object.freeze(['~/.bub/skills', '.bub/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.bub/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  'minimax-code': Object.freeze({
    skillDirs: Object.freeze(['~/.minimax/skills', '.minimax/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.minimax/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  fx: Object.freeze({
    skillDirs: Object.freeze(['~/.fx/skills', '.fx/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.fx/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  vibe: Object.freeze({
    skillDirs: Object.freeze(['~/.vibe/skills', '.vibe/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.vibe/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  oi: Object.freeze({
    skillDirs: Object.freeze(['~/.oi/skills', '.oi/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.oi/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
  acp: Object.freeze({
    skillDirs: Object.freeze(['~/.cairn/acp/skills', '.cairn/skills']),
    mcpConfigPaths: Object.freeze([
      Object.freeze({ path: '~/.cairn/acp/mcp.json', format: 'json-mcpServers', scope: 'global' }),
    ]),
  }),
});
