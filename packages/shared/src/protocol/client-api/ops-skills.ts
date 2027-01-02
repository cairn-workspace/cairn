import { appendQuery, type CairnApiOpDef, enc } from './types.js';

export const SKILLS_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'skills.ls',
    domain: 'skills',
    action: 'ls',
    method: 'GET',
    routeTemplate: '/api/skills',
    summary: 'List team and discovered skills.',
    agentPolicy: { group: 'read-settings', risk: 'low', readOnly: true },
    params: {
      teamId: {
        in: 'query',
        type: 'string',
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
    },
    buildPath: (input) =>
      appendQuery('/api/skills', [
        ['teamId', typeof input.teamId === 'string' ? input.teamId : undefined],
      ]),
  },
  {
    id: 'skills.get',
    domain: 'skills',
    action: 'get',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/:sid',
    summary: 'Inspect a skill and list its files.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}`,
  },
  {
    id: 'skills.file',
    domain: 'skills',
    action: 'file',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/:sid/file',
    summary: 'Read a file inside a skill directory.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      fileName: {
        in: 'query',
        type: 'string',
        cliFlag: 'file',
        description: 'Relative file path inside the skill (defaults to SKILL.md)',
      },
    },
    buildPath: (input) =>
      appendQuery(
        `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/file`,
        [['fileName', typeof input.fileName === 'string' ? input.fileName : undefined]],
      ),
  },
  {
    id: 'skills.create',
    domain: 'skills',
    action: 'create',
    method: 'POST',
    routeTemplate: '/api/skills',
    summary: 'Create a reusable local skill (SKILL.md + optional scripts).',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: {
        in: 'query',
        type: 'string',
        cliFlag: 'team',
        autoTeamId: true,
        description: 'Team ID (defaults to instance team)',
      },
      body: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'CreateSkillBody JSON ({ name, description, files })',
      },
    },
    buildPath: (input) =>
      appendQuery('/api/skills', [
        ['teamId', typeof input.teamId === 'string' ? input.teamId : undefined],
      ]),
    buildBody: (input) => input.body,
  },
  {
    id: 'skills.update',
    domain: 'skills',
    action: 'update',
    method: 'PUT',
    routeTemplate: '/api/teams/:id/skills/:sid',
    summary: 'Update a local skill (auto-snapshots the previous version for rollback).',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      body: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'CreateSkillBody JSON ({ name, description, files })',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}`,
    buildBody: (input) => input.body,
  },
  {
    id: 'skills.delete',
    domain: 'skills',
    action: 'delete',
    method: 'DELETE',
    routeTemplate: '/api/teams/:id/skills/:sid',
    summary: 'Delete a local skill.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}`,
  },
  {
    id: 'skills.lock',
    domain: 'skills',
    action: 'lock',
    method: 'PUT',
    routeTemplate: '/api/teams/:id/skills/:sid/lock',
    summary: 'Lock or unlock a skill so agents cannot modify or roll it back.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      locked: {
        in: 'body',
        type: 'boolean',
        required: true,
        description: 'Whether the skill is locked against agent edits',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/lock`,
    buildBody: (input) => ({ locked: Boolean(input.locked) }),
  },
  {
    id: 'skills.archived',
    domain: 'skills',
    action: 'archived',
    method: 'GET',
    routeTemplate: '/api/teams/:id/archived-skills',
    summary: 'List archived skills.',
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
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/archived-skills`,
  },
  {
    id: 'skills.restore',
    domain: 'skills',
    action: 'restore',
    method: 'POST',
    routeTemplate: '/api/teams/:id/archived-skills/:sid/restore',
    summary: 'Restore an archived skill.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Archived skill ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/archived-skills/${enc(input.skillId, 'skillId')}/restore`,
  },
  {
    id: 'skills.versions',
    domain: 'skills',
    action: 'versions',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/:sid/versions',
    summary: 'List saved pre-update snapshots for a local skill.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/versions`,
  },
  {
    id: 'skills.rollback',
    domain: 'skills',
    action: 'rollback',
    method: 'POST',
    routeTemplate: '/api/teams/:id/skills/:sid/rollback',
    summary: 'Rollback a local skill to a saved snapshot (latest by default).',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      versionId: {
        in: 'body',
        type: 'string',
        cliFlag: 'version',
        description: 'Optional snapshot versionId (defaults to latest)',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/rollback`,
    buildBody: (input) =>
      typeof input.versionId === 'string' && input.versionId !== ''
        ? { versionId: input.versionId }
        : {},
  },
  {
    id: 'skills.candidates',
    domain: 'skills',
    action: 'candidates',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/github-candidates',
    summary: 'List SKILL.md candidates in a GitHub repository.',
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
      repo: {
        in: 'query',
        type: 'string',
        cliFlag: 'repo',
        description: 'GitHub repository (owner/repo or https://github.com/owner/repo)',
      },
    },
    buildPath: (input) =>
      appendQuery(`/api/teams/${enc(input.teamId, 'teamId')}/skills/github-candidates`, [
        ['repo', typeof input.repo === 'string' ? input.repo : undefined],
      ]),
  },
  {
    id: 'skills.import',
    domain: 'skills',
    action: 'import',
    method: 'POST',
    routeTemplate: '/api/teams/:id/skills/import',
    summary:
      'Import a skill from a GitHub URL or local directory (auto-resolves single-skill repos).',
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
      url: {
        in: 'body',
        type: 'string',
        cliFlag: 'url',
        description: 'GitHub repository or subdirectory URL',
      },
      localPath: {
        in: 'body',
        type: 'string',
        cliFlag: 'local-path',
        description: 'Local skill or repository directory path outside Cairn directories',
      },
    },
    buildPath: (input) => `/api/teams/${enc(input.teamId, 'teamId')}/skills/import`,
    buildBody: (input) => ({
      ...(typeof input.url === 'string' && input.url !== '' ? { url: input.url } : {}),
      ...(typeof input.localPath === 'string' && input.localPath !== ''
        ? { localPath: input.localPath }
        : {}),
    }),
  },
  {
    id: 'skills.state',
    domain: 'skills',
    action: 'state',
    method: 'PATCH',
    routeTemplate: '/api/teams/:id/skills/:sid/state',
    summary: 'Enable or disable a skill for the team.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      enabled: {
        in: 'body',
        type: 'boolean',
        cliFlag: 'enabled',
        description: 'Whether the skill is enabled',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/state`,
    buildBody: (input) => ({
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
    }),
  },
  {
    id: 'skills.refresh',
    domain: 'skills',
    action: 'refresh',
    method: 'POST',
    routeTemplate: '/api/teams/:id/skills/:sid/refresh',
    summary: 'Refresh an imported skill from its original GitHub or local source.',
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
      skillId: {
        in: 'path',
        type: 'string',
        required: true,
        cliFlag: 'id',
        description: 'Skill ID',
      },
      replaceModified: {
        in: 'body',
        type: 'boolean',
        cliFlag: 'replace-modified',
        description: 'Overwrite local edits inside the imported skill directory',
      },
    },
    buildPath: (input) =>
      `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}/refresh`,
    buildBody: (input) => ({
      ...(typeof input.replaceModified === 'boolean'
        ? { replaceModified: input.replaceModified }
        : {}),
    }),
  },
];
