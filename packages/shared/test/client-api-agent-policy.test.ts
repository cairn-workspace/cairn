import {
  AGENT_POLICY_RISKS,
  AGENT_TOOL_GROUP_IDS,
  CAIRN_API_OPS,
  type CairnApiOpDef,
  evaluateAgentOpAccess,
  listAgentVisibleOps,
  summarizeAgentToolPolicies,
} from '@cairn/shared/client-api';
import { describe, expect, test } from 'vitest';

const FORBIDDEN_OP_PATTERN =
  /secret|credential|api[-_]?key|token|cookie|reveal|billing|extra[-_]?usage|account.*delete|delete.*account|\/accounts\/[^/]+\/[^/]+$/i;

function isForbiddenCandidate(op: CairnApiOpDef): boolean {
  if (op.method === 'DELETE' && /\/accounts\//i.test(op.routeTemplate)) {
    return true;
  }
  if (/\/(secret|secrets|secret-requests|billing|extra-usage)\b/i.test(op.routeTemplate)) {
    return true;
  }
  if (FORBIDDEN_OP_PATTERN.test(op.id)) {
    return true;
  }
  return op.id === 'chief.answer-code' || op.id === 'chief.answer-project-create';
}

describe('CAIRN_API_OPS agentPolicy full-enumeration contract', () => {
  test('every op in CAIRN_API_OPS defines a valid group and risk', () => {
    expect(CAIRN_API_OPS.length).toBeGreaterThan(0);
    for (const op of CAIRN_API_OPS) {
      expect(op.agentPolicy, `${op.id} missing agentPolicy`).toBeDefined();
      expect(
        AGENT_TOOL_GROUP_IDS.includes(op.agentPolicy.group),
        `${op.id} has invalid group ${String(op.agentPolicy.group)}`,
      ).toBe(true);
      expect(
        AGENT_POLICY_RISKS.includes(op.agentPolicy.risk),
        `${op.id} has invalid risk ${String(op.agentPolicy.risk)}`,
      ).toBe(true);
      if (op.agentPolicy.readOnly !== undefined) {
        expect(typeof op.agentPolicy.readOnly).toBe('boolean');
      }
    }
  });

  test('ops touching secrets, account deletion, or billing/extra-usage are strictly forbid', () => {
    for (const op of CAIRN_API_OPS) {
      if (isForbiddenCandidate(op)) {
        expect(
          op.agentPolicy.risk,
          `${op.id} (${op.method} ${op.routeTemplate}) must be forbid`,
        ).toBe('forbid');
      }
    }
  });

  test('listAgentVisibleOps omits every forbid op and every op in a disabled group', () => {
    const allVisible = listAgentVisibleOps();
    for (const op of allVisible) {
      expect(op.agentPolicy.risk, `${op.id} leaked forbid op`).not.toBe('forbid');
    }

    const expectedForbidden = CAIRN_API_OPS.filter((op) => op.agentPolicy.risk === 'forbid');
    expect(expectedForbidden.length).toBeGreaterThan(0);
    for (const forbidden of expectedForbidden) {
      expect(allVisible.some((op) => op.id === forbidden.id)).toBe(false);
    }

    for (const disabledGroup of AGENT_TOOL_GROUP_IDS) {
      const filtered = listAgentVisibleOps({ [disabledGroup]: false });
      expect(filtered.some((op) => op.agentPolicy.group === disabledGroup)).toBe(false);
      expect(filtered.some((op) => op.agentPolicy.risk === 'forbid')).toBe(false);
    }
  });

  test('evaluateAgentOpAccess rejects forbid ops with 403 and disabled group ops with 403', () => {
    const forbidOp = CAIRN_API_OPS.find((op) => op.agentPolicy.risk === 'forbid');
    expect(forbidOp).toBeDefined();
    if (!forbidOp) return;
    expect(evaluateAgentOpAccess(forbidOp)).toMatchObject({
      allowed: false,
      status: 403,
      reason: 'forbidden_op',
    });

    const lowOp = CAIRN_API_OPS.find(
      (op) => op.agentPolicy.risk === 'low' && op.agentPolicy.group === 'read-settings',
    );
    expect(lowOp).toBeDefined();
    if (!lowOp) return;
    expect(evaluateAgentOpAccess(lowOp, { 'read-settings': true })).toEqual({ allowed: true });
    expect(evaluateAgentOpAccess(lowOp, { 'read-settings': false })).toMatchObject({
      allowed: false,
      status: 403,
      reason: 'group_disabled',
      group: 'read-settings',
    });

    const confirmOp = CAIRN_API_OPS.find((op) => op.agentPolicy.risk === 'confirm');
    expect(confirmOp).toBeDefined();
    if (!confirmOp) return;
    expect(evaluateAgentOpAccess(confirmOp, { [confirmOp.agentPolicy.group]: true })).toMatchObject(
      {
        allowed: false,
        status: 403,
        reason: 'requires_confirmation',
      },
    );
  });

  test('summarizeAgentToolPolicies counts groups, risks, and blockedOps accurately', () => {
    const summary = summarizeAgentToolPolicies({ 'switch-runtime': false });
    const groupSum = AGENT_TOOL_GROUP_IDS.reduce((acc, id) => acc + summary.groupCounts[id], 0);
    const riskSum = AGENT_POLICY_RISKS.reduce((acc, id) => acc + summary.riskCounts[id], 0);
    expect(groupSum).toBe(CAIRN_API_OPS.length);
    expect(riskSum).toBe(CAIRN_API_OPS.length);
    for (const op of CAIRN_API_OPS) {
      if (op.agentPolicy.risk === 'forbid' || op.agentPolicy.group === 'switch-runtime') {
        expect(summary.blockedOps).toContain(op.id);
      }
    }
  });

  test('negative fixture catches leaked forbid op and missing policy', () => {
    const missingPolicy: Omit<CairnApiOpDef, 'agentPolicy'> & {
      agentPolicy?: CairnApiOpDef['agentPolicy'];
    } = {
      id: 'bad.missing',
      domain: 'bad',
      action: 'missing',
      method: 'GET',
      routeTemplate: '/api/teams/:id/bad',
      summary: 'Missing policy fixture',
      params: {},
      buildPath: () => '/api/teams/t1/bad',
    };

    expect(missingPolicy.agentPolicy).toBeUndefined();

    const leakedForbidFixture: CairnApiOpDef = {
      id: 'accounts.delete',
      domain: 'accounts',
      action: 'delete',
      method: 'DELETE',
      routeTemplate: '/api/teams/:id/machines/:mid/accounts/:vendor/:accountId',
      summary: 'Delete account fixture',
      agentPolicy: { group: 'confirm-actions', risk: 'low' },
      params: {},
      buildPath: () => '/api/teams/t1/machines/m1/accounts/claude/a1',
    };
    expect(isForbiddenCandidate(leakedForbidFixture)).toBe(true);
    expect(leakedForbidFixture.agentPolicy.risk).not.toBe('forbid');

    const realForbidFixture: CairnApiOpDef = {
      ...leakedForbidFixture,
      agentPolicy: { group: 'confirm-actions', risk: 'forbid' },
    };
    expect(listAgentVisibleOps(undefined, [realForbidFixture])).toEqual([]);
  });

  test('projects.delete requires projectId path param and confirm agentPolicy', () => {
    const op = CAIRN_API_OPS.find((entry) => entry.id === 'projects.delete');
    expect(op).toBeDefined();
    if (!op) return;
    expect(op.method).toBe('DELETE');
    expect(op.routeTemplate).toBe('/api/projects/:id');
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'confirm' });
    expect(op.params.projectId?.required).toBe(true);
    expect(op.buildPath({ projectId: 'p 9' })).toBe('/api/projects/p%209');
  });

  test('search.query requires q query param and read-only workspace-ops agentPolicy', () => {
    const op = CAIRN_API_OPS.find((entry) => entry.id === 'search.query');
    expect(op).toBeDefined();
    if (!op) return;
    expect(op.method).toBe('GET');
    expect(op.routeTemplate).toBe('/api/search');
    expect(op.agentPolicy).toEqual({ group: 'workspace-ops', risk: 'low', readOnly: true });
    expect(op.params.q?.required).toBe(true);
    expect(op.buildPath({ q: 'telemetry migration' })).toBe('/api/search?q=telemetry%20migration');
  });
});
