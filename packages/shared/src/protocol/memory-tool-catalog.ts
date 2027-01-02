import type { RemoteToolDef } from '../models/agent-backend.js';
import { MEMORY_WRITE_CRITERION, TEAM_MEMORY_MAX_CHARS } from './memory.js';
import { TOOL_NAMES } from './tool-names.js';

export interface MemoryToolCatalogEntry {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required: readonly string[];
    readonly additionalProperties: false;
  };
  readonly replaySafe: true;
}

const MEMORY_SEARCH_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: { type: 'string', enum: ['search', 'read', 'list', 'versions'] },
    query: { type: 'string' },
    path: { type: 'string' },
    cursor: { type: 'string' },
    scope: { type: 'string', enum: ['global', 'project'] },
    projectId: { type: 'string' },
    limit: { type: 'number' },
  },
  required: [] as const,
  additionalProperties: false as const,
};

const MEMORY_WRITE_INPUT_SCHEMA = {
  type: 'object' as const,
  properties: {
    action: {
      type: 'string',
      enum: ['append', 'patch', 'create', 'update', 'delete', 'write'],
    },
    path: { type: 'string' },
    title: { type: 'string' },
    content: { type: 'string' },
    oldText: { type: 'string' },
    newText: { type: 'string' },
    scope: { type: 'string', enum: ['global', 'project'] },
    projectId: { type: 'string' },
    baseVersion: { type: 'string' },
  },
  required: ['action'] as const,
  additionalProperties: false as const,
};

const MEMORY_WRITE_BASE_DESCRIPTION = [
  `Atomically append, patch, create, update, or delete team/project Markdown memory. Prefer action "append" (with content) to add a new rule to MEMORY.md or a topic file without reading or rewriting the whole file, and action "patch" (with oldText, newText, and baseVersion from ${TOOL_NAMES.memorySearch}) for targeted edits; reserve update/write for full-file rewrites. A stale baseVersion or dropped protected line is refused. Only MEMORY.md is always loaded; topic files are searchable on demand and not auto-loaded on future turns.`,
  MEMORY_WRITE_CRITERION,
].join(' ');

const COORDINATOR_MEMORY_WRITE_DESCRIPTION = [
  MEMORY_WRITE_BASE_DESCRIPTION,
  'Pass scope "global" for cross-project owner/team preferences (writes team MEMORY.md) and scope "project" (or omit on a project thread) for facts learned during work (writes project MEMORY.md). Each fact has one home: standing project rules and settings (instructions, shipInstruction, baseBranch, proactivity) belong in update_project, not project MEMORY.md.',
  `Team memory holds at most ${TEAM_MEMORY_MAX_CHARS.toLocaleString('en-US')} characters and a write past that fails, so merge or delete old entries first. Before you change an existing file, read its latest baseVersion with ${TOOL_NAMES.memorySearch}; an old one returns 409.`,
].join('\n');

export const MEMORY_TOOL_CATALOG = Object.freeze({
  memorySearch: Object.freeze({
    name: TOOL_NAMES.memorySearch,
    description: `Search, list, inspect versions of, or page-read team/project Markdown memory. For action "search", pass 2-4 core keywords (include English and Chinese terms if cross-lingual); for multi-hop questions, follow discovered entities with another search; if 0 hits return, retry broader terms or action "list". With action "read", pass a path to get a bounded page and version (follow nextCursor until null); pass that version as ${TOOL_NAMES.memoryWrite} baseVersion.`,
    inputSchema: MEMORY_SEARCH_INPUT_SCHEMA,
    replaySafe: true as const,
  }) satisfies MemoryToolCatalogEntry,
  memoryWrite: Object.freeze({
    name: TOOL_NAMES.memoryWrite,
    description: MEMORY_WRITE_BASE_DESCRIPTION,
    coordinatorDescription: COORDINATOR_MEMORY_WRITE_DESCRIPTION,
    inputSchema: MEMORY_WRITE_INPUT_SCHEMA,
    replaySafe: true as const,
  }) satisfies MemoryToolCatalogEntry & { readonly coordinatorDescription: string },
});

function stripOpenApiForbidden(schema: {
  readonly type: 'object';
  readonly properties: Readonly<Record<string, unknown>>;
  readonly required: readonly string[];
  readonly additionalProperties: false;
}): Record<string, unknown> {
  return {
    type: schema.type,
    properties: schema.properties,
    required: schema.required,
  };
}

function toRemoteToolDef(
  entry: MemoryToolCatalogEntry,
  description: string = entry.description,
): RemoteToolDef {
  return {
    name: entry.name,
    description,
    parameters: stripOpenApiForbidden(entry.inputSchema),
    replaySafe: entry.replaySafe,
  };
}

export const WORKER_MEMORY_REMOTE_TOOLS: readonly RemoteToolDef[] = [
  toRemoteToolDef(MEMORY_TOOL_CATALOG.memorySearch),
  toRemoteToolDef(MEMORY_TOOL_CATALOG.memoryWrite),
];

export const COORDINATOR_MEMORY_REMOTE_TOOLS: readonly RemoteToolDef[] = [
  toRemoteToolDef(MEMORY_TOOL_CATALOG.memorySearch),
  toRemoteToolDef(
    MEMORY_TOOL_CATALOG.memoryWrite,
    MEMORY_TOOL_CATALOG.memoryWrite.coordinatorDescription,
  ),
];
