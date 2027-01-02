import { describe, expect, test } from 'vitest';
import { SKILLS_API_OPS } from '../src/protocol/client-api/ops-skills.js';

function getOp(id: string) {
  const op = SKILLS_API_OPS.find((entry) => entry.id === id);
  if (!op) throw new Error(`${id} missing from SKILLS_API_OPS`);
  return op;
}

describe('SKILLS_API_OPS repo-skill management contracts', () => {
  test('skills.candidates defines read-only GET contract and encodes repo query', () => {
    const op = getOp('skills.candidates');
    expect(op.method).toBe('GET');
    expect(op.routeTemplate).toBe('/api/teams/:id/skills/github-candidates');
    expect(op.agentPolicy).toEqual({ group: 'read-settings', risk: 'low', readOnly: true });
    expect(op.params.teamId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'team',
      autoTeamId: true,
    });
    expect(op.buildPath({ teamId: 't1', repo: 'acme/skills' })).toBe(
      '/api/teams/t1/skills/github-candidates?repo=acme%2Fskills',
    );
    expect(op.buildPath({ teamId: 't1' })).toBe('/api/teams/t1/skills/github-candidates');
  });

  test('skills.import defines confirm-actions POST contract and builds selective body', () => {
    const op = getOp('skills.import');
    expect(op.method).toBe('POST');
    expect(op.routeTemplate).toBe('/api/teams/:id/skills/import');
    expect(op.agentPolicy).toEqual({ group: 'confirm-actions', risk: 'confirm' });
    expect(op.params.teamId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'team',
      autoTeamId: true,
    });
    expect(op.buildPath({ teamId: 't1' })).toBe('/api/teams/t1/skills/import');
    expect(op.buildBody?.({ url: 'https://github.com/acme/s', localPath: '' })).toEqual({
      url: 'https://github.com/acme/s',
    });
    expect(op.buildBody?.({ localPath: '/opt/s' })).toEqual({ localPath: '/opt/s' });
  });

  test('skills.state defines workspace-ops PATCH contract and builds enabled body', () => {
    const op = getOp('skills.state');
    expect(op.method).toBe('PATCH');
    expect(op.routeTemplate).toBe('/api/teams/:id/skills/:sid/state');
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low' });
    expect(op.params.teamId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'team',
      autoTeamId: true,
    });
    expect(op.params.skillId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'id',
    });
    expect(op.buildPath({ teamId: 't1', skillId: 'deslopify' })).toBe(
      '/api/teams/t1/skills/deslopify/state',
    );
    expect(op.buildBody?.({ enabled: false })).toEqual({ enabled: false });
  });

  test('skills.refresh defines workspace-ops POST contract and builds replaceModified body', () => {
    const op = getOp('skills.refresh');
    expect(op.method).toBe('POST');
    expect(op.routeTemplate).toBe('/api/teams/:id/skills/:sid/refresh');
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low' });
    expect(op.params.teamId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'team',
      autoTeamId: true,
    });
    expect(op.params.skillId).toMatchObject({
      in: 'path',
      type: 'string',
      required: true,
      cliFlag: 'id',
    });
    expect(op.buildPath({ teamId: 't1', skillId: 'deslopify' })).toBe(
      '/api/teams/t1/skills/deslopify/refresh',
    );
    expect(op.buildBody?.({ replaceModified: true })).toEqual({ replaceModified: true });
  });
});
