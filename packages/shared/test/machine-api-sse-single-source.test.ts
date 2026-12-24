import { describe, expect, it } from 'vitest';
import {
  ACCOUNT_LOGIN_RATE_WINDOW_MS,
  ACCOUNT_LOGIN_TERMINAL_RETENTION_MS,
  AUTH_JWKS_KEY_CACHE_MS,
  AUTH_JWKS_KEY_FETCH_TIMEOUT_MS,
  AUTH_JWKS_KEY_REFETCH_COOLDOWN_MS,
  accountVendorSignsInOncePerRunner,
  MACHINE_API_ROUTES,
  MACHINE_ENDPOINTS,
  machineApiPath,
  machinePresenceEventSchema,
  PROVIDER_SOLD_BY,
  projectUpdatedEventSchema,
  SSE_CHANNELS,
  SSE_EVENT_TYPES,
  todoDeletedEventSchema,
} from '../src/index.js';

describe('machine API route constants and path builders', () => {
  it('exposes canonical static routes consistent with MACHINE_ENDPOINTS and SSE_CHANNELS', () => {
    expect(MACHINE_API_ROUTES.enroll).toBe('/api/machine/enroll');
    expect(MACHINE_API_ROUTES.enrollStart).toBe('/api/machine/enroll/start');
    expect(MACHINE_API_ROUTES.enrollPoll).toBe('/api/machine/enroll/poll');
    expect(MACHINE_API_ROUTES.me).toBe('/api/machine/me');
    expect(MACHINE_API_ROUTES.presence).toBe('/api/machine/presence');
    expect(MACHINE_API_ROUTES.stream).toBe('/api/machine/stream');
    expect(MACHINE_ENDPOINTS.map((e) => e.path)).toEqual([
      MACHINE_API_ROUTES.enroll,
      MACHINE_API_ROUTES.enrollStart,
      MACHINE_API_ROUTES.enrollPoll,
      MACHINE_API_ROUTES.me,
      MACHINE_API_ROUTES.presence,
      MACHINE_API_ROUTES.stream,
    ]);
    expect(SSE_CHANNELS.find((c) => c.id === 'machine')?.endpoint).toBe(MACHINE_API_ROUTES.stream);
  });

  it('builds URL-encoded parameterized machine API paths', () => {
    expect(machineApiPath.mcpProxy('my/slug')).toBe('/api/machine/mcp-proxy/my%2Fslug');
    expect(machineApiPath.workspacesReclaimable('m/1')).toBe(
      '/api/machines/m%2F1/workspaces/reclaimable',
    );
    expect(machineApiPath.workspacesReclaimable('m/1', '?limit=5')).toBe(
      '/api/machines/m%2F1/workspaces/reclaimable?limit=5',
    );
    expect(machineApiPath.computerCall('call-1')).toBe('/api/machine/computer/call-1');
    expect(machineApiPath.computerAttachment('call-1')).toBe(
      '/api/machine/computer/call-1/attachment',
    );
    expect(machineApiPath.computerSecrets('call-1')).toBe('/api/machine/computer/call-1/secrets');
    expect(machineApiPath.tool('r/1')).toBe('/api/machine/tool/r%2F1');
    expect(machineApiPath.workspaceFile('r/1')).toBe('/api/machine/workspace-file/r%2F1');
    expect(machineApiPath.workspaceFileRaw('r/1')).toBe('/api/machine/workspace-file-raw/r%2F1');
    expect(machineApiPath.workspaceTestMerge('r/1')).toBe(
      '/api/machine/workspace-test-merge/r%2F1',
    );
    expect(machineApiPath.accountsChange('r/1')).toBe('/api/machine/accounts/change/r%2F1');
    expect(machineApiPath.modelCheck('r/1')).toBe('/api/machine/model-check/r%2F1');
    expect(machineApiPath.antigravityUsageClaim('r/1')).toBe(
      '/api/machine/antigravity/usage/r%2F1/claim',
    );
    expect(machineApiPath.antigravityUsageResult('r/1')).toBe(
      '/api/machine/antigravity/usage/r%2F1/result',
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
});

describe('SSE event type constants', () => {
  it('matches SSE Zod schemas and canonical event names', () => {
    expect(SSE_EVENT_TYPES).toEqual({
      machinePresence: 'machine_presence',
      sessionUpdated: 'session.updated',
      projectUpdated: 'project.updated',
      todoDeleted: 'todo.deleted',
    });
    expect(
      machinePresenceEventSchema.parse({
        type: SSE_EVENT_TYPES.machinePresence,
        machineId: 'm1',
        online: true,
      }).type,
    ).toBe('machine_presence');
    expect(
      projectUpdatedEventSchema.parse({
        type: SSE_EVENT_TYPES.projectUpdated,
        projectId: 'p1',
      }).type,
    ).toBe('project.updated');
    expect(
      todoDeletedEventSchema.parse({
        type: SSE_EVENT_TYPES.todoDeleted,
        todoId: 't1',
      }).type,
    ).toBe('todo.deleted');
  });
});

describe('auth, rate-limit, and provider constants', () => {
  it('exports unified auth JWKS and account login limits', () => {
    expect(AUTH_JWKS_KEY_FETCH_TIMEOUT_MS).toBe(5_000);
    expect(AUTH_JWKS_KEY_CACHE_MS).toBe(600_000);
    expect(AUTH_JWKS_KEY_REFETCH_COOLDOWN_MS).toBe(30_000);
    expect(ACCOUNT_LOGIN_TERMINAL_RETENTION_MS).toBe(300_000);
    expect(ACCOUNT_LOGIN_RATE_WINDOW_MS).toBe(60_000);
  });

  it('exports PROVIDER_SOLD_BY and handles arbitrary strings in accountVendorSignsInOncePerRunner', () => {
    expect(PROVIDER_SOLD_BY).toEqual({
      'opencode-go': 'opencode',
      'kimi-coding': 'kimi',
      'qwen-token-plan': 'qwen',
      'qwen-token-plan-cn': 'qwen',
      'qwen-token-plan-individual': 'qwen',
      'z-ai-coding-cn': 'z-ai',
    });
    expect(accountVendorSignsInOncePerRunner('codebuddy')).toBe(true);
    expect(accountVendorSignsInOncePerRunner('doubao')).toBe(true);
    expect(accountVendorSignsInOncePerRunner('claude')).toBe(false);
    expect(accountVendorSignsInOncePerRunner('unknown-vendor')).toBe(false);
  });
});
