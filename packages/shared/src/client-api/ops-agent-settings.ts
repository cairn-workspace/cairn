import { type CairnApiOpDef, enc } from './types.js';

export const AGENT_SETTINGS_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'settings.agent-tools-get',
    domain: 'settings',
    action: 'agent-tools-get',
    method: 'GET',
    routeTemplate: '/api/teams/:id/settings/agent-tools',
    summary: 'Read persisted agent tool group toggles and policy summary.',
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
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/settings/agent-tools`,
  },
  {
    id: 'settings.agent-tools-update',
    domain: 'settings',
    action: 'agent-tools-update',
    method: 'PATCH',
    routeTemplate: '/api/teams/:id/settings/agent-tools',
    summary: 'Update persisted agent tool group toggles.',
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
      groups: {
        in: 'body',
        type: 'json',
        description: 'Partial map of agent tool group IDs to booleans',
      },
      body: {
        in: 'body',
        type: 'json',
        description: 'Full update payload JSON ({ groups: { ... } })',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/settings/agent-tools`,
    buildBody: (input) => {
      if (input.groups && typeof input.groups === 'object' && !Array.isArray(input.groups)) {
        return { groups: input.groups };
      }
      if (input.body && typeof input.body === 'object' && !Array.isArray(input.body)) {
        return input.body;
      }
      return { groups: {} };
    },
  },
  {
    id: 'settings.agent-snapshot',
    domain: 'settings',
    action: 'agent-snapshot',
    method: 'GET',
    routeTemplate: '/api/teams/:id/settings/agent-snapshot',
    summary: 'Read desensitized settings, active account, backup pool metadata, and quota summary.',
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
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/settings/agent-snapshot`,
  },
];
