import type { AvailableInstallation, Runtime, SessionOptions } from '@cairn/oar-runtime';
import { describe, expect, test } from 'vitest';
import {
  checkCoordinatorNativeOpen,
  createCoordinatorRuntimeRegistry,
} from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { makeFakeRuntime, makeFakeSession } from './fake-oar-session.js';

function createCapturingOpencodeRuntime(): {
  readonly runtime: Runtime;
  readonly captured: SessionOptions[];
} {
  const captured: SessionOptions[] = [];
  const runtime = makeFakeRuntime({
    id: 'opencode',
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      captured.push(options);
      return makeFakeSession({ id: 'oc-sess-1' });
    },
  });
  return { runtime, captured };
}

describe('opencode Coordinator tool permission boundary', () => {
  test('denies shell, execute, edit, and external_directory in OPENCODE_CONFIG_CONTENT for Coordinator sessions', async () => {
    const { runtime, captured } = createCapturingOpencodeRuntime();
    const registry = createCoordinatorRuntimeRegistry({ overrides: { opencode: runtime } });

    await checkCoordinatorNativeOpen({
      runtime: 'opencode',
      role: 'coordinator',
      registry,
      cwd: '/tmp/cairn-coordinator-empty',
      env: {
        OPENCODE_CONFIG_CONTENT: JSON.stringify({
          model: 'opencode/deepseek-v4.1-flash-free',
          permission: { shell: 'allow', custom_tool: 'allow' },
        }),
      },
    });

    expect(captured).toHaveLength(1);
    const raw = captured[0]?.env?.OPENCODE_CONFIG_CONTENT;
    expect(typeof raw).toBe('string');
    const parsed = JSON.parse(raw ?? '{}') as {
      model?: string;
      permission?: Record<string, string>;
    };
    expect(parsed.model).toBe('opencode/deepseek-v4.1-flash-free');
    expect(parsed.permission?.custom_tool).toBe('allow');
    expect(parsed.permission?.bash).toBe('deny');
    expect(parsed.permission?.['automation*']).toBe('deny');
    expect(parsed.permission?.shell).toBe('deny');
    expect(parsed.permission?.execute).toBe('deny');
    expect(parsed.permission?.external_directory).toBe('deny');
    expect(parsed.permission?.edit).toBe('deny');
    expect(parsed.permission?.write).toBe('deny');
    expect(parsed.permission?.patch).toBe('deny');
    expect(parsed.permission?.glob).toBe('deny');
    expect(parsed.permission?.grep).toBe('deny');
    expect(parsed.permission?.list).toBe('deny');
  });

  test('denies shell and write tools for side_chat without blocking read-only search', async () => {
    const { runtime, captured } = createCapturingOpencodeRuntime();
    const registry = createCoordinatorRuntimeRegistry({ overrides: { opencode: runtime } });

    await checkCoordinatorNativeOpen({
      runtime: 'opencode',
      role: 'side_chat',
      registry,
      cwd: '/tmp/cairn-sidechat',
    });

    expect(captured).toHaveLength(1);
    const raw = captured[0]?.env?.OPENCODE_CONFIG_CONTENT;
    expect(typeof raw).toBe('string');
    const parsed = JSON.parse(raw ?? '{}') as { permission?: Record<string, string> };
    expect(parsed.permission?.bash).toBe('deny');
    expect(parsed.permission?.shell).toBe('deny');
    expect(parsed.permission?.execute).toBe('deny');
    expect(parsed.permission?.edit).toBe('deny');
    expect(parsed.permission?.glob).toBeUndefined();
  });
});
