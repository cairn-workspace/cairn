import type { HostToolDefinition } from '@cairn/oar-runtime';
import { TOOL_NAMES } from '@cairn/shared';
import { type CoordinatorMcpDeps, num, str } from './oar-coordinator-mcp-validation.js';
import { findThread, readThread } from './thread-search-index.js';

export function findThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: TOOL_NAMES.findThread,
    alwaysLoad: false,
    description:
      'Search historical chief and worker threads by keywords, touched file, projectId, or scope.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Keywords (EN/CJK).' },
        file: { type: 'string', description: 'File path or basename.' },
        projectId: { type: 'string', description: 'Project id filter.' },
        scope: { type: 'string', description: 'all (default), chief, or worker.' },
        limit: { type: 'number', description: 'Max results (1-25, default 10).' },
      },
    },
    invoke: async (args) =>
      findThread(deps.db, {
        teamId: deps.teamId,
        scopedProjectId: deps.projectId ?? null,
        ...(str(args, 'query') !== undefined ? { query: str(args, 'query') } : {}),
        ...(str(args, 'file') !== undefined ? { file: str(args, 'file') } : {}),
        ...(str(args, 'projectId') !== undefined ? { projectId: str(args, 'projectId') } : {}),
        ...(str(args, 'scope') === 'chief' ||
        str(args, 'scope') === 'worker' ||
        str(args, 'scope') === 'all'
          ? { scope: str(args, 'scope') as 'all' | 'chief' | 'worker' }
          : {}),
        ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}),
        streamsDir: deps.store.streamsDir(),
      }),
  };
}

export function readThreadTool(deps: CoordinatorMcpDeps): HostToolDefinition {
  return {
    name: TOOL_NAMES.readThread,
    alwaysLoad: false,
    description: 'Read paginated messages from a historical chief or worker thread by threadId.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Thread id.' },
        offset: { type: 'number', description: '0-based offset (default 0).' },
        limit: { type: 'number', description: 'Page size (1-50, default 20).' },
      },
      required: ['threadId'],
    },
    invoke: async (args) =>
      readThread(deps.db, {
        teamId: deps.teamId,
        scopedProjectId: deps.projectId ?? null,
        threadId: str(args, 'threadId') ?? '',
        ...(num(args, 'offset') !== undefined ? { offset: num(args, 'offset') } : {}),
        ...(num(args, 'limit') !== undefined ? { limit: num(args, 'limit') } : {}),
        streamsDir: deps.store.streamsDir(),
      }),
  };
}
