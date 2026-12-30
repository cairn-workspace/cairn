import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createOarHarnessRegistry,
  isOarHarnessRuntimeId,
  OAR_HARNESS_RUNTIME_IDS,
  resolveDefaultPiRuntime,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';
import { claudeRuntime, codexRuntime, cursorRuntime } from '../src/harnesses/runtimes.js';

describe('harness-registry', () => {
  it('validates known and unknown runtime ids', () => {
    expect(OAR_HARNESS_RUNTIME_IDS.length).toBeGreaterThan(0);
    expect(isOarHarnessRuntimeId('claude')).toBe(true);
    expect(isOarHarnessRuntimeId('pi')).toBe(true);
    expect(isOarHarnessRuntimeId('nonexistent-harness')).toBe(false);
  });

  it('resolves static runtimes, default pi runtime, and overrides in precedence order', () => {
    expect(resolveOarHarnessRuntime('claude')).toBe(claudeRuntime);
    expect(resolveOarHarnessRuntime('codex')).toBe(codexRuntime);

    const defaultPi = resolveOarHarnessRuntime('pi');
    expect(defaultPi.id).toBe('pi');
    expect(defaultPi).not.toBe(claudeRuntime);

    expect(resolveOarHarnessRuntime('pi', { piRuntime: codexRuntime })).toBe(codexRuntime);
    expect(
      resolveOarHarnessRuntime('pi', {
        piRuntime: codexRuntime,
        runtimes: { pi: cursorRuntime },
      }),
    ).toBe(cursorRuntime);
    expect(
      resolveOarHarnessRuntime('claude', {
        runtimes: { claude: codexRuntime },
      }),
    ).toBe(codexRuntime);
  });

  it('resolves default pi runtime with and without sibling pi-rpc-entry.mjs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-pi-entry-'));
    try {
      const withoutEntry = resolveDefaultPiRuntime(dir);
      expect(withoutEntry.id).toBe('pi');

      writeFileSync(join(dir, 'pi-rpc-entry.mjs'), 'export {};\n', 'utf8');
      const withEntry = resolveDefaultPiRuntime(dir);
      expect(withEntry.id).toBe('pi');
      expect(withEntry).not.toBe(withoutEntry);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('caches resolved runtimes and applies piRuntime and overrides options in createOarHarnessRegistry', () => {
    const defaultRegistry = createOarHarnessRegistry();
    expect(defaultRegistry.list()).toBe(OAR_HARNESS_RUNTIME_IDS);
    expect(defaultRegistry.has('claude')).toBe(true);
    expect(defaultRegistry.has('unknown')).toBe(false);

    const firstPi = defaultRegistry.get('pi');
    const secondPi = defaultRegistry.get('pi');
    expect(firstPi).toBe(secondPi);
    expect(defaultRegistry.get('claude')).toBe(claudeRuntime);

    const piOnlyRegistry = createOarHarnessRegistry({ piRuntime: codexRuntime });
    expect(piOnlyRegistry.get('pi')).toBe(codexRuntime);
    expect(piOnlyRegistry.get('claude')).toBe(claudeRuntime);

    const overridesRegistry = createOarHarnessRegistry({
      piRuntime: codexRuntime,
      overrides: { claude: cursorRuntime },
    });
    expect(overridesRegistry.get('pi')).toBe(codexRuntime);
    expect(overridesRegistry.get('claude')).toBe(cursorRuntime);
  });
});
