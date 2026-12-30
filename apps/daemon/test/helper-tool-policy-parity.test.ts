import {
  getRoleProfile,
  ownedDisallowedToolsForRuntime,
  UnsupportedOptionError,
  VERIFIER_READONLY_TOOLS,
} from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import {
  buildHelperSpawnOptions,
  wrapRuntimesForReadOnlyHelpers,
} from '../src/engine/oar/helper-crew/readonly-runtime.js';
import { SHARED_READONLY_ENV_KEY } from '../src/engine/oar/helper-crew/types.js';

describe('issue #8184: helper runtime tool policy parity via resolveRuntimeToolPolicy', () => {
  test('buildHelperSpawnOptions enforces Cairn-owned disallowedTools for both shared and worktree Claude helpers', () => {
    const ownedClaude = ownedDisallowedToolsForRuntime('claude', undefined, true) ?? [];
    expect(ownedClaude.length).toBeGreaterThan(0);

    const worktreeOpts = buildHelperSpawnOptions({
      input: { runtime: 'claude', task: 'implement feature' },
      workspaceMode: 'worktree',
      targetCwd: '/tmp/wt-helper',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(worktreeOpts.disallowedTools).toBeDefined();
    for (const tool of ownedClaude) {
      expect(worktreeOpts.disallowedTools).toContain(tool);
    }
    expect(worktreeOpts.disallowedTools).not.toContain('Write');

    const sharedOpts = buildHelperSpawnOptions({
      input: { runtime: 'claude', task: 'review code', workspaceMode: 'shared' },
      workspaceMode: 'shared',
      targetCwd: '/tmp/shared-helper',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(sharedOpts.disallowedTools).toBeDefined();
    for (const tool of VERIFIER_READONLY_TOOLS) {
      expect(sharedOpts.disallowedTools).toContain(tool);
    }
    for (const tool of ownedClaude) {
      expect(sharedOpts.disallowedTools).toContain(tool);
    }

    const agyWorktreeOpts = buildHelperSpawnOptions({
      input: { runtime: 'antigravity', task: 'implement feature' },
      workspaceMode: 'worktree',
      targetCwd: '/tmp/wt-agy',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(agyWorktreeOpts.disallowedTools).toBeUndefined();

    const agySharedOpts = buildHelperSpawnOptions({
      input: { runtime: 'antigravity', task: 'review code', workspaceMode: 'shared' },
      workspaceMode: 'shared',
      targetCwd: '/tmp/shared-agy',
      depth: 0,
      parentSessionId: 'parent-1',
    });
    expect(agySharedOpts.disallowedTools).toBeUndefined();
    expect(getRoleProfile('worker', { depth: 1 }).role).toBe('worker');
    expect(getRoleProfile('worker', { depth: 1 }).canSpawnSubworker).toBe(false);
  });

  test('wrapRuntimesForReadOnlyHelpers applies owned disallowedTools to write helpers and falls back cleanly on UnsupportedOptionError', async () => {
    const ownedClaude = ownedDisallowedToolsForRuntime('claude', undefined, true) ?? [];
    const captured: Array<{ readonly disallowedTools?: readonly string[] }> = [];

    const innerRuntime = {
      id: 'claude',
      async session(
        _installation: unknown,
        opts: { readonly disallowedTools?: readonly string[] },
      ) {
        captured.push({ disallowedTools: opts.disallowedTools });
        return {} as never;
      },
    };

    const wrapped = wrapRuntimesForReadOnlyHelpers({ get: () => innerRuntime as never });
    const rt = wrapped.get('claude');
    expect(rt).toBeDefined();

    await rt!.session({} as never, {
      cwd: '/tmp/wt',
      env: { CAIRN_HELPER_DEPTH: '1' },
    });
    await rt!.session({} as never, {
      cwd: '/tmp/shared',
      env: { CAIRN_HELPER_DEPTH: '1', [SHARED_READONLY_ENV_KEY]: '1' },
    });

    expect(captured[0]?.disallowedTools).toBeDefined();
    for (const tool of ownedClaude) {
      expect(captured[0]?.disallowedTools).toContain(tool);
    }
    expect(captured[0]?.disallowedTools).not.toContain('Write');

    expect(captured[1]?.disallowedTools).toBeDefined();
    for (const tool of [...VERIFIER_READONLY_TOOLS, ...ownedClaude]) {
      expect(captured[1]?.disallowedTools).toContain(tool);
    }

    const fallbackCaptured: Array<{ readonly disallowedTools?: readonly string[] }> = [];
    let attempt = 0;
    const refusingRuntime = {
      id: 'claude',
      async session(
        _installation: unknown,
        opts: { readonly disallowedTools?: readonly string[] },
      ) {
        attempt += 1;
        fallbackCaptured.push({ disallowedTools: opts.disallowedTools });
        if (attempt === 1 && opts.disallowedTools !== undefined) {
          throw new UnsupportedOptionError('disallowedTools', 'not supported');
        }
        return {} as never;
      },
    };

    const wrappedRefusing = wrapRuntimesForReadOnlyHelpers({
      get: () => refusingRuntime as never,
    });
    await wrappedRefusing.get('claude')!.session({} as never, {
      cwd: '/tmp/wt',
      env: { CAIRN_HELPER_DEPTH: '1' },
      disallowedTools: [...ownedClaude],
    });

    expect(fallbackCaptured).toHaveLength(2);
    expect(fallbackCaptured[0]?.disallowedTools).toBeDefined();
    expect(fallbackCaptured[1]?.disallowedTools).toBeUndefined();
  });
});
