import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import { z } from 'zod';
import {
  CHAIN_VERIFICATION_MATRIX_PATH,
  DUNE_ROLE_PROFILES,
  DUNE_ROLES,
  DURABLE_STATE_KEYS,
  defineTool,
  getRoleProfile,
  SINGLE_WRITER_REGISTRY,
  validateSingleWriterAllowlist,
} from '../src/dune-slots.js';

describe('dune slot schemas (#8181)', () => {
  test('declares exactly 5 canonical RoleProfile records with consistent capabilities', () => {
    expect(DUNE_ROLES).toEqual(['coordinator', 'worker', 'helper', 'side_chat', 'oneshot']);
    expect(Object.keys(DUNE_ROLE_PROFILES).sort()).toEqual([...DUNE_ROLES].sort());

    const coordinator = getRoleProfile('coordinator');
    expect(coordinator.canWriteWorkspace).toBe(false);
    expect(coordinator.canDispatchTasks).toBe(true);
    expect(coordinator.canAskOwner).toBe(true);

    const worker = getRoleProfile('worker');
    expect(worker.canWriteWorkspace).toBe(true);
    expect(worker.canDispatchTasks).toBe(false);

    const sideChat = getRoleProfile('side_chat');
    expect(sideChat.canWriteWorkspace).toBe(false);
    expect(sideChat.canMutateDurableState).toBe(false);

    const oneshot = getRoleProfile('oneshot');
    expect(oneshot.canWriteWorkspace).toBe(false);
    expect(oneshot.canAskOwner).toBe(false);
  });

  test('defineTool enforces required trustTier, roles, inputSchema, handler, and evalCaseIds', () => {
    const schema = z.object({ query: z.string().min(1) });
    const tool = defineTool({
      name: 'lookup_status',
      roles: ['coordinator', 'worker'],
      trustTier: 'read_only',
      inputSchema: schema,
      handler: async ({ query }) => ({ ok: true, query }),
      evalCaseIds: ['eval-status-1'],
    });
    expect(tool.name).toBe('lookup_status');
    expect(tool.roles).toEqual(['coordinator', 'worker']);
    expect(tool.trustTier).toBe('read_only');
    expect(tool.evalCaseIds).toEqual(['eval-status-1']);
    expect(Object.isFrozen(tool)).toBe(true);

    expect(() =>
      defineTool({
        name: 'bad_no_eval',
        roles: ['coordinator'],
        trustTier: 'read_only',
        inputSchema: schema,
        handler: async () => ({}),
        evalCaseIds: [] as unknown as readonly [string, ...string[]],
      }),
    ).toThrow(/evalCaseIds/);

    expect(() =>
      defineTool({
        name: 'bad_dup_role',
        roles: ['coordinator', 'coordinator'],
        trustTier: 'read_only',
        inputSchema: schema,
        handler: async () => ({}),
        evalCaseIds: ['eval-1'],
      }),
    ).toThrow(/duplicate/i);

    expect(() =>
      defineTool({
        name: 'bad_tier',
        roles: ['coordinator'],
        trustTier: 'god_mode' as unknown as 'read_only',
        inputSchema: schema,
        handler: async () => ({}),
        evalCaseIds: ['eval-1'],
      }),
    ).toThrow(/trustTier/);
  });

  test('single-writer registry covers all 7 durable state families and points to real owner modules', () => {
    const repoRoot = resolve(import.meta.dirname, '../../..');
    expect(DURABLE_STATE_KEYS).toEqual([
      'todo.phase',
      'chief.watches',
      'account_holds',
      'plannedScopes',
      'interaction_card_settlement',
      'deleteTodo',
      'deleteProject',
      'OarStreamStore.projection',
    ]);
    for (const key of DURABLE_STATE_KEYS) {
      const entry = SINGLE_WRITER_REGISTRY[key];
      expect(entry.state).toBe(key);
      expect(existsSync(resolve(repoRoot, entry.ownerModule))).toBe(true);
    }
    expect(CHAIN_VERIFICATION_MATRIX_PATH).toBe('scripts/gates/chain-verification-matrix.json');
  });

  test('validateSingleWriterAllowlist enforces monotonic ceiling, owner approval ref, and expiry', () => {
    const ok = validateSingleWriterAllowlist(
      [
        {
          state: 'todo.phase',
          filePath: 'apps/server/src/services/tasks/build-stop.ts',
          approvedRef: 'PR#8181',
          expiresAt: '2027-01-15',
          reason: 'legacy phase transition pending migration',
        },
      ],
      { nowIso: '2026-12-29', maxCount: 1 },
    );
    expect(ok).toEqual({ ok: true, violations: [] });

    const expired = validateSingleWriterAllowlist(
      [
        {
          state: 'todo.phase',
          filePath: 'apps/server/src/services/tasks/build-stop.ts',
          approvedRef: 'PR#8181',
          expiresAt: '2026-12-01',
          reason: 'expired exception',
        },
      ],
      { nowIso: '2026-12-29', maxCount: 1 },
    );
    expect(expired.ok).toBe(false);
    expect(expired.violations.some((v) => v.includes('expired'))).toBe(true);

    const overCap = validateSingleWriterAllowlist(
      [
        {
          state: 'todo.phase',
          filePath: 'a.ts',
          approvedRef: 'PR#1',
          expiresAt: '2027-02-01',
          reason: 'r1',
        },
        {
          state: 'chief.watches',
          filePath: 'b.ts',
          approvedRef: '',
          expiresAt: '2027-02-01',
          reason: 'r2',
        },
      ],
      { nowIso: '2026-12-29', maxCount: 1 },
    );
    expect(overCap.ok).toBe(false);
    expect(overCap.violations.some((v) => v.includes('ratchet'))).toBe(true);
    expect(overCap.violations.some((v) => v.includes('approvedRef'))).toBe(true);
  });

  test('DUNE_ROLE_PROFILES locks exact capability booleans for all 5 roles', () => {
    expect(getRoleProfile('coordinator')).toMatchObject({
      canWriteWorkspace: false,
      canDispatchTasks: true,
      canAskOwner: true,
      canMutateDurableState: true,
      maxTurns: null,
    });
    expect(getRoleProfile('worker')).toMatchObject({
      canWriteWorkspace: true,
      canDispatchTasks: false,
      canAskOwner: true,
      canMutateDurableState: false,
      maxTurns: null,
    });
    for (const [role, maxTurns] of [
      ['helper', 8],
      ['side_chat', 4],
      ['oneshot', 1],
    ] as const) {
      expect(getRoleProfile(role)).toMatchObject({
        canWriteWorkspace: false,
        canDispatchTasks: false,
        canAskOwner: false,
        canMutateDurableState: false,
        maxTurns,
      });
    }
  });
});
