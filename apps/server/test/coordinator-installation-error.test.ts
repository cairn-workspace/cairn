import type { Runtime } from '@cairn/oar-runtime';
import { describe, expect, it } from 'vitest';
import {
  checkCoordinatorNativeOpen,
  createCoordinatorRuntimeRegistry,
} from '../src/services/coordinator/oar-coordinator-runtime.js';

describe('Coordinator installation probe error surfacing', () => {
  it('surfaces installationSnapshot.code, reason, and command when unsupported', async () => {
    const base = createCoordinatorRuntimeRegistry().get('codebuddy');
    const fakeRuntime: Runtime = {
      ...base,
      installation: async () => ({
        kind: 'unsupported' as const,
        code: 'readiness_failed' as const,
        via: 'executable' as const,
        command: '/opt/homebrew/bin/codebuddy',
        reason: '--help failed',
      }),
    };
    const registry = createCoordinatorRuntimeRegistry({
      overrides: { codebuddy: fakeRuntime },
    });
    await expect(
      checkCoordinatorNativeOpen({
        runtime: 'codebuddy',
        registry,
        cwd: process.cwd(),
        model: 'hy4flash-free',
      }),
    ).rejects.toThrow(
      /Coordinator runtime codebuddy is unavailable: unsupported.*readiness_failed.*--help failed.*\/opt\/homebrew\/bin\/codebuddy/,
    );
  });

  it('preserves concise not_found message for missing binaries', async () => {
    const base = createCoordinatorRuntimeRegistry().get('codebuddy');
    const fakeRuntime: Runtime = {
      ...base,
      installation: async () => ({ kind: 'not_found' as const }),
    };
    const registry = createCoordinatorRuntimeRegistry({
      overrides: { codebuddy: fakeRuntime },
    });
    await expect(
      checkCoordinatorNativeOpen({
        runtime: 'codebuddy',
        registry,
        cwd: process.cwd(),
      }),
    ).rejects.toThrow(/^Coordinator runtime codebuddy is unavailable: not_found$/);
  });
});
