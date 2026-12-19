import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import {
  type MachineRuntimeFacts,
  machineRuntimeAvailable,
} from '../src/services/machines/runtime-availability.js';

function runtimeEntry(
  runtime: OarRuntimeInventoryEntry['runtime'],
  installState: OarRuntimeInventoryEntry['installState'],
): OarRuntimeInventoryEntry {
  return {
    runtime,
    installState,
    installable: true,
    authState: 'logged_in',
    version: '1.0.0',
    models: [],
    probedAt: 0,
  };
}

function emptyFacts(overrides: Partial<MachineRuntimeFacts> = {}): MachineRuntimeFacts {
  return {
    claudeCodeReport: null,
    capabilities: null,
    ...overrides,
  };
}

describe('machineRuntimeAvailable', () => {
  test('treats pi as always available regardless of capabilities or reports', () => {
    expect(machineRuntimeAvailable(emptyFacts(), 'pi')).toBe(true);
  });

  test('uses capabilities.runtimes entry installState when present and ignores unrelated runtimes', () => {
    const facts = emptyFacts({
      capabilities: {
        runtimes: [runtimeEntry('codex', 'available'), runtimeEntry('opencode', 'not_found')],
      },
    });
    expect(machineRuntimeAvailable(facts, 'codex')).toBe(true);
    expect(machineRuntimeAvailable(facts, 'opencode')).toBe(false);
    expect(machineRuntimeAvailable(facts, 'kimi')).toBe(false);
  });

  test('prefers capabilities.runtimes over legacy installed flags when an entry exists', () => {
    const facts = emptyFacts({
      claudeCodeReport: { installed: true },
      capabilities: {
        devin: { installed: true, version: '1.0.0' },
        antigravity: { installed: true, version: '1.0.0' },
        runtimes: [
          runtimeEntry('claude', 'not_found'),
          runtimeEntry('devin', 'not_found'),
          runtimeEntry('antigravity', 'not_found'),
        ],
      },
    });
    expect(machineRuntimeAvailable(facts, 'claude-code')).toBe(false);
    expect(machineRuntimeAvailable(facts, 'devin')).toBe(false);
    expect(machineRuntimeAvailable(facts, 'antigravity')).toBe(false);
  });

  test('falls back to legacy capabilities and claudeCodeReport when runtimes inventory omits the harness', () => {
    const installedFacts = emptyFacts({
      claudeCodeReport: { installed: true },
      capabilities: {
        devin: { installed: true, version: '1.0.0' },
        antigravity: { installed: true, version: '1.0.0' },
      },
    });
    expect(machineRuntimeAvailable(installedFacts, 'devin')).toBe(true);
    expect(machineRuntimeAvailable(installedFacts, 'antigravity')).toBe(true);
    expect(machineRuntimeAvailable(installedFacts, 'claude-code')).toBe(true);
    expect(machineRuntimeAvailable(installedFacts, 'claude')).toBe(true);

    const uninstalledFacts = emptyFacts({
      claudeCodeReport: { installed: false },
      capabilities: {
        devin: { installed: false },
        antigravity: { installed: false },
      },
    });
    expect(machineRuntimeAvailable(uninstalledFacts, 'devin')).toBe(false);
    expect(machineRuntimeAvailable(uninstalledFacts, 'antigravity')).toBe(false);
    expect(machineRuntimeAvailable(uninstalledFacts, 'claude-code')).toBe(false);
    expect(machineRuntimeAvailable(uninstalledFacts, 'codex')).toBe(false);
  });
});
