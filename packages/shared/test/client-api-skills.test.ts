import { describe, expect, test } from 'vitest';
import {
  CAIRN_API_OP_BY_ID,
  CAIRN_API_OPS,
  findCliApiOp,
  listCliApiDomains,
} from '../src/client-api/index.js';

const EXPECTED_SKILL_ACTIONS = [
  'ls',
  'get',
  'file',
  'create',
  'update',
  'delete',
  'state',
  'lock',
  'versions',
  'rollback',
  'refresh',
] as const;

describe('SKILLS_API_OPS contract (#7118)', () => {
  test('registers all 11 skills operations in CAIRN_API_OPS and CLI domains', () => {
    expect(listCliApiDomains()).toContain('skills');
    const skillOps = CAIRN_API_OPS.filter((op) => op.domain === 'skills');
    expect(skillOps.map((op) => op.action).sort()).toEqual([...EXPECTED_SKILL_ACTIONS].sort());
    for (const action of EXPECTED_SKILL_ACTIONS) {
      const id = `skills.${action}`;
      const op = CAIRN_API_OP_BY_ID.get(id);
      expect(op).toBeDefined();
      expect(findCliApiOp('skills', action)?.id).toBe(id);
    }
  });

  test('builds valid REST paths for versions and rollback ops', () => {
    const versionsOp = CAIRN_API_OP_BY_ID.get('skills.versions');
    const rollbackOp = CAIRN_API_OP_BY_ID.get('skills.rollback');
    expect(versionsOp?.method).toBe('GET');
    expect(versionsOp?.buildPath({ teamId: 't1', skillId: 'my-skill' })).toBe(
      '/api/teams/t1/skills/my-skill/versions',
    );
    expect(rollbackOp?.method).toBe('POST');
    expect(rollbackOp?.buildPath({ teamId: 't1', skillId: 'my-skill' })).toBe(
      '/api/teams/t1/skills/my-skill/rollback',
    );
    expect(rollbackOp?.buildBody?.({ versionId: 'v-123' })).toEqual({ versionId: 'v-123' });
  });
});
