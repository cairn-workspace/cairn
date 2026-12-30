import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  isOarHarnessRuntimeId,
  OAR_HARNESS_RUNTIME_IDS,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';

describe('per-session MCP support invariant (#7787)', () => {
  it('guarantees every managed harness supports per-session mcpServers and declares mcpTransports', () => {
    expect(OAR_MANAGED_HARNESSES.length).toBeGreaterThanOrEqual(21);
    for (const id of OAR_HARNESS_RUNTIME_IDS) {
      const runtime = resolveOarHarnessRuntime(id);
      expect(
        runtime.refusedSessionOptions?.mcpServers,
        `${id} must support per-session mcpServers`,
      ).toBeUndefined();
      const cap = runtime as { mcpTransports?: readonly string[] };
      if (cap.mcpTransports !== undefined) {
        expect(
          cap.mcpTransports.length,
          `${id} must not declare empty mcpTransports`,
        ).toBeGreaterThan(0);
      }
    }
  });

  it('excludes retired non-MCP runtimes (bottega, morph, cybion) from managed harnesses', () => {
    const ids = OAR_MANAGED_HARNESSES.map((h) => h.id);
    for (const retired of ['bottega', 'morph', 'cybion']) {
      expect(ids).not.toContain(retired);
      expect(isOarHarnessRuntimeId(retired)).toBe(false);
    }
  });
});
