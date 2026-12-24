import { afterAll, afterEach, beforeEach, vi } from 'vitest';
import { cleanupTestTempDirs } from '../../../scripts/testing/test-tmpdir.mjs';
import { installNetworkGuard, takeUnstubbedCalls } from './network-guard.js';

type ServerFileHook = () => void | Promise<void>;

interface ServerFileHookRegistry {
  beforeEach: Set<ServerFileHook>;
  afterEach: Set<ServerFileHook>;
  afterAll: Set<ServerFileHook>;
}

const HOOKS_KEY = Symbol.for('cairn.serverTestFileHooks');

function hookRegistry(): ServerFileHookRegistry {
  const store = globalThis as Record<symbol, ServerFileHookRegistry | undefined>;
  let registry = store[HOOKS_KEY];
  if (registry === undefined) {
    registry = { beforeEach: new Set(), afterEach: new Set(), afterAll: new Set() };
    store[HOOKS_KEY] = registry;
  }
  return registry;
}

export function registerServerFileHooks(hooks: {
  beforeEach?: ServerFileHook;
  afterEach?: ServerFileHook;
  afterAll?: ServerFileHook;
}): void {
  const registry = hookRegistry();
  if (hooks.beforeEach !== undefined) registry.beforeEach.add(hooks.beforeEach);
  if (hooks.afterEach !== undefined) registry.afterEach.add(hooks.afterEach);
  if (hooks.afterAll !== undefined) registry.afterAll.add(hooks.afterAll);
}

if (process.env.VITEST !== undefined) {
  installNetworkGuard();

  beforeEach(async () => {
    for (const hook of hookRegistry().beforeEach) await hook();
  });

  afterEach(async () => {
    for (const hook of hookRegistry().afterEach) await hook();
    const calls = takeUnstubbedCalls();
    if (calls.length > 0)
      throw new Error(`server test made unstubbed network calls:\n${calls.join('\n')}`);
  });

  afterAll(async () => {
    for (const hook of hookRegistry().afterAll) await hook();
    vi.restoreAllMocks();
    cleanupTestTempDirs();
  });
}
