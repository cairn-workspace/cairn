import { type CairnApiOpDef, enc } from './types.js';

export const MEMORY_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'memories.ls',
    domain: 'memories',
    action: 'ls',
    method: 'GET',
    routeTemplate: '/api/teams/:id/memories',
    summary: 'List team and project memories.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/memories`,
  },
  {
    id: 'memories.patch',
    domain: 'memories',
    action: 'patch',
    method: 'PATCH',
    routeTemplate: '/api/teams/:id/memories/:mid',
    summary: 'Update a team memory entry.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
      memoryId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Memory ID',
      },
      title: { in: 'body', type: 'string', description: 'Optional updated memory title' },
      content: { in: 'body', type: 'string', required: true, description: 'Updated memory text' },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/memories/${enc(input.memoryId, 'memoryId')}`,
    buildBody: (input) => ({
      ...(typeof input.title === 'string' ? { title: input.title } : {}),
      content: String(input.content ?? ''),
    }),
  },
  {
    id: 'memories.delete',
    domain: 'memories',
    action: 'delete',
    method: 'DELETE',
    routeTemplate: '/api/teams/:id/memories/:mid',
    summary: 'Delete a team memory entry.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
      memoryId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Memory ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/memories/${enc(input.memoryId, 'memoryId')}`,
  },
  {
    id: 'chief.compaction',
    domain: 'chief',
    action: 'compaction',
    method: 'GET',
    routeTemplate: '/api/teams/:id/chief/threads/:tid/compactions/:cid',
    summary: 'Fetch the compaction summary for a coordinator thread marker.',
    agentPolicy: { group: 'read-settings', risk: 'low', readOnly: true },
    params: {
      teamId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
      threadId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'thread',
        description: 'Coordinator thread ID',
      },
      compactionId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Compaction marker ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/chief/threads/${enc(input.threadId, 'threadId')}/compactions/${enc(input.compactionId, 'compactionId')}`,
  },
];
