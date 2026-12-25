import { appendQuery, type CairnApiOpDef, enc } from './types.js';

const teamPath = {
  in: 'path' as const,
  type: 'string' as const,
  required: true,
  cliFlag: 'team',
  autoTeamId: true,
  description: 'Team ID (defaults to instance team)',
};

const teamQuery = {
  in: 'query' as const,
  type: 'string' as const,
  cliFlag: 'team',
  autoTeamId: true,
  description: 'Team ID (defaults to instance team)',
};

const skillIdParam = {
  in: 'path' as const,
  type: 'string' as const,
  required: true,
  cliFlag: 'id',
  description: 'Skill ID',
};

const skillBase = (input: Record<string, unknown>) =>
  `/api/teams/${enc(input.teamId, 'teamId')}/skills/${enc(input.skillId, 'skillId')}`;

export const SKILLS_API_OPS: readonly CairnApiOpDef[] = [
  {
    id: 'skills.ls',
    domain: 'skills',
    action: 'ls',
    method: 'GET',
    routeTemplate: '/api/skills',
    summary: 'List team and local skills.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: { teamId: teamQuery },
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
    summary: 'Inspect a skill record and its file list.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: { teamId: teamPath, skillId: skillIdParam },
    buildPath: skillBase,
  },
  {
    id: 'skills.file',
    domain: 'skills',
    action: 'file',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/:sid/file',
    summary: 'Read a file from a skill directory.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      fileName: {
        in: 'query',
        type: 'string',
        cliFlag: 'file',
        description: 'Relative path inside the skill (defaults to SKILL.md)',
      },
    },
    buildPath: (input) =>
      appendQuery(`${skillBase(input)}/file`, [
        ['fileName', typeof input.fileName === 'string' ? input.fileName : undefined],
      ]),
  },
  {
    id: 'skills.create',
    domain: 'skills',
    action: 'create',
    method: 'POST',
    routeTemplate: '/api/skills',
    summary: 'Create a local skill from a JSON payload.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: teamQuery,
      name: { in: 'body', type: 'string', required: true, description: 'Skill ID / name' },
      description: { in: 'body', type: 'string', required: true, description: 'Skill description' },
      files: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'Array of {path, content, executable?} files',
      },
    },
    buildPath: (input) =>
      appendQuery('/api/skills', [
        ['teamId', typeof input.teamId === 'string' ? input.teamId : undefined],
      ]),
    buildBody: (input) => ({
      name: input.name,
      description: input.description,
      files: input.files,
    }),
  },
  {
    id: 'skills.update',
    domain: 'skills',
    action: 'update',
    method: 'PUT',
    routeTemplate: '/api/teams/:id/skills/:sid',
    summary: 'Update a local skill (auto-snapshots prior version).',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      name: { in: 'body', type: 'string', required: true, description: 'Skill ID / name' },
      description: { in: 'body', type: 'string', required: true, description: 'Skill description' },
      files: {
        in: 'body',
        type: 'json',
        required: true,
        description: 'Array of {path, content, executable?} files',
      },
    },
    buildPath: skillBase,
    buildBody: (input) => ({
      name: input.name,
      description: input.description,
      files: input.files,
    }),
  },
  {
    id: 'skills.delete',
    domain: 'skills',
    action: 'delete',
    method: 'DELETE',
    routeTemplate: '/api/teams/:id/skills/:sid',
    summary: 'Delete a local skill to trash.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: { teamId: teamPath, skillId: skillIdParam },
    buildPath: skillBase,
  },
  {
    id: 'skills.state',
    domain: 'skills',
    action: 'state',
    method: 'PATCH',
    routeTemplate: '/api/teams/:id/skills/:sid/state',
    summary: 'Enable, disable, or archive a skill.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      enabled: { in: 'body', type: 'boolean', description: 'Whether the skill is enabled' },
      archived: { in: 'body', type: 'boolean', description: 'Whether the skill is archived' },
    },
    buildPath: (input) => `${skillBase(input)}/state`,
    buildBody: (input) => ({
      ...(typeof input.enabled === 'boolean' ? { enabled: input.enabled } : {}),
      ...(typeof input.archived === 'boolean' ? { archived: input.archived } : {}),
    }),
  },
  {
    id: 'skills.lock',
    domain: 'skills',
    action: 'lock',
    method: 'PUT',
    routeTemplate: '/api/teams/:id/skills/:sid/lock',
    summary: 'Lock or unlock a skill against agent edits.',
    agentPolicy: { group: 'confirm-actions', risk: 'confirm' },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      locked: {
        in: 'body',
        type: 'boolean',
        required: true,
        description: 'Lock state (true/false)',
      },
    },
    buildPath: (input) => `${skillBase(input)}/lock`,
    buildBody: (input) => ({ locked: Boolean(input.locked) }),
  },
  {
    id: 'skills.versions',
    domain: 'skills',
    action: 'versions',
    method: 'GET',
    routeTemplate: '/api/teams/:id/skills/:sid/versions',
    summary: 'List pre-update snapshot versions for a skill.',
    agentPolicy: { group: 'workspace-ops', risk: 'low', readOnly: true },
    params: { teamId: teamPath, skillId: skillIdParam },
    buildPath: (input) => `${skillBase(input)}/versions`,
  },
  {
    id: 'skills.rollback',
    domain: 'skills',
    action: 'rollback',
    method: 'POST',
    routeTemplate: '/api/teams/:id/skills/:sid/rollback',
    summary: 'Roll back a skill to a saved snapshot version.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      versionId: {
        in: 'body',
        type: 'string',
        required: true,
        cliFlag: 'version',
        description: 'Snapshot version ID from skills.versions',
      },
    },
    buildPath: (input) => `${skillBase(input)}/rollback`,
    buildBody: (input) => ({ versionId: String(input.versionId ?? '') }),
  },
  {
    id: 'skills.refresh',
    domain: 'skills',
    action: 'refresh',
    method: 'POST',
    routeTemplate: '/api/teams/:id/skills/:sid/refresh',
    summary: 'Refresh an imported skill from its recorded source.',
    agentPolicy: { group: 'workspace-ops', risk: 'low' },
    params: {
      teamId: teamPath,
      skillId: skillIdParam,
      replaceModified: {
        in: 'body',
        type: 'boolean',
        cliFlag: 'replace-modified',
        description: 'Overwrite local edits when refreshing',
      },
    },
    buildPath: (input) => `${skillBase(input)}/refresh`,
    buildBody: (input) => ({
      ...(typeof input.replaceModified === 'boolean'
        ? { replaceModified: input.replaceModified }
        : {}),
    }),
  },
];
