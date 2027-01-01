import { describe, expect, it } from 'vitest';
import {
  CLAIM_BACKOFF_CAP_MS,
  CLAIM_POLL_INTERVAL_MS,
  HOST_NAME_NEEDS_LOOPBACK_REFUSAL,
  HOST_NAME_TAKEN_REFUSAL,
  LOCAL_HOST_PROOF_REFUSAL,
  LOCAL_MACHINE_NEEDS_OWNER_REFUSAL,
  MACHINE_API_ROUTES,
  MACHINE_ENDPOINTS,
  machineApiPath,
  ONLINE_SEQUENCE_CANON,
  REMOTE_TOOL_TIMEOUT_MS,
} from '../src/protocol/machine-api.js';

describe('machine-api', () => {
  it('encodes dynamic machine API path segments and preserves query suffixes', () => {
    expect(machineApiPath.mcpProxy('a/b?c=1')).toBe('/api/machine/mcp-proxy/a%2Fb%3Fc%3D1');
    expect(machineApiPath.workspacesReclaimable('m/1')).toBe(
      '/api/machines/m%2F1/workspaces/reclaimable',
    );
    expect(machineApiPath.workspacesReclaimable('m/1', '?limit=5')).toBe(
      '/api/machines/m%2F1/workspaces/reclaimable?limit=5',
    );
    expect(machineApiPath.computerCall('c1')).toBe('/api/machine/computer/c1');
    expect(machineApiPath.computerAttachment('c1')).toBe('/api/machine/computer/c1/attachment');
    expect(machineApiPath.computerSecrets('c1')).toBe('/api/machine/computer/c1/secrets');
    expect(machineApiPath.appOutput('r/1')).toBe('/api/machine/app-output/r%2F1');
    expect(machineApiPath.tool('r/2')).toBe('/api/machine/tool/r%2F2');
    expect(machineApiPath.workspaceFile('r/3')).toBe('/api/machine/workspace-file/r%2F3');
    expect(machineApiPath.workspaceTestMerge('r/4')).toBe(
      '/api/machine/workspace-test-merge/r%2F4',
    );
    expect(machineApiPath.accountsChange('r/5')).toBe('/api/machine/accounts/change/r%2F5');
    expect(machineApiPath.modelCheck('r/6')).toBe('/api/machine/model-check/r%2F6');
    expect(machineApiPath.antigravityUsageClaim('r/7')).toBe(
      '/api/machine/antigravity/usage/r%2F7/claim',
    );
    expect(machineApiPath.antigravityUsageResult('r/8')).toBe(
      '/api/machine/antigravity/usage/r%2F8/result',
    );
    expect(machineApiPath.oarSessionHelpers('s/1')).toBe('/api/machine/oar/sessions/s%2F1/helpers');
    expect(machineApiPath.oarSessionWaitSlot('s/1')).toBe(
      '/api/machine/oar/sessions/s%2F1/wait-slot',
    );
    expect(machineApiPath.oarSessionAppend('s/1')).toBe('/api/machine/oar/sessions/s%2F1/append');
    expect(machineApiPath.oarSessionControlResult('s/1')).toBe(
      '/api/machine/oar/sessions/s%2F1/control-result',
    );
    expect(machineApiPath.oarSessionStatus('s/1')).toBe('/api/machine/oar/sessions/s%2F1/status');
  });

  it('keeps routes, endpoints, timeouts, and refusal strings consistent', () => {
    const routeValues = new Set<string>(Object.values(MACHINE_API_ROUTES));
    for (const route of routeValues) {
      expect(route.startsWith('/api/machine')).toBe(true);
    }
    for (const endpoint of MACHINE_ENDPOINTS) {
      expect(routeValues.has(endpoint.path)).toBe(true);
    }
    expect(CLAIM_POLL_INTERVAL_MS).toBe(75_000);
    expect(CLAIM_BACKOFF_CAP_MS).toBe(30_000);
    expect(REMOTE_TOOL_TIMEOUT_MS).toBe(10_000);
    expect(LOCAL_HOST_PROOF_REFUSAL).toContain('local host runner');
    expect(HOST_NAME_NEEDS_LOOPBACK_REFUSAL).toContain('loopback');
    expect(LOCAL_MACHINE_NEEDS_OWNER_REFUSAL).toContain('owner approval');
    expect(HOST_NAME_TAKEN_REFUSAL).toContain('host name');
    expect(ONLINE_SEQUENCE_CANON).toHaveLength(5);
  });
});
