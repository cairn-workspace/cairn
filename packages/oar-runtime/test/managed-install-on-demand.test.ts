import { MANAGED_INSTALL_RUNTIME_IDS } from '@cairn/shared';
import { describe, expect, it, vi } from 'vitest';
import {
  CORE_STARTUP_CATALOG_RUNTIMES,
  isCoreStartupCatalogRuntime,
  mapRuntimeModels,
  probeAllManagedRuntimes,
  probeManagedRuntime,
} from '../src/harnesses/managed-install.js';

describe('managed runtime on-demand catalog policy', () => {
  it('classifies core startup catalog runtimes separately from heavy on-demand runtimes', () => {
    expect([...CORE_STARTUP_CATALOG_RUNTIMES].sort()).toEqual([
      'antigravity',
      'claude',
      'codex',
      'opencode',
      'pi',
    ]);
    expect(isCoreStartupCatalogRuntime('claude')).toBe(true);
    expect(isCoreStartupCatalogRuntime('codex')).toBe(true);
    expect(isCoreStartupCatalogRuntime('antigravity')).toBe(true);
    expect(isCoreStartupCatalogRuntime('opencode')).toBe(true);
    expect(isCoreStartupCatalogRuntime('pi')).toBe(true);
    expect(isCoreStartupCatalogRuntime('devin')).toBe(false);
    expect(isCoreStartupCatalogRuntime('codebuddy')).toBe(false);
    expect(isCoreStartupCatalogRuntime('minimax-code')).toBe(false);
    expect(isCoreStartupCatalogRuntime('doubao')).toBe(false);
  });

  it('skips listModels for non-core runtimes under core_when_logged_in even when logged in', async () => {
    const devinListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'devin-1', displayName: 'Devin 1' }],
    }));
    const codebuddyListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'cb-1', displayName: 'CodeBuddy 1' }],
    }));

    const devin = await probeManagedRuntime('devin', {
      includeModels: true,
      catalogPolicy: 'core_when_logged_in',
      runtimes: {
        devin: {
          id: 'devin',
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/usr/local/bin/devin',
            version: '1.0.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: devinListModels,
        } as never,
      },
    });
    const codebuddy = await probeManagedRuntime('codebuddy', {
      includeModels: true,
      catalogPolicy: 'core_when_logged_in',
      runtimes: {
        codebuddy: {
          id: 'codebuddy',
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/usr/local/bin/codebuddy',
            version: '2.0.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: codebuddyListModels,
        } as never,
      },
    });

    expect(devin.installState).toBe('available');
    expect(devin.authState).toBe('logged_in');
    expect(devin.models).toBeUndefined();
    expect(devinListModels).not.toHaveBeenCalled();

    expect(codebuddy.installState).toBe('available');
    expect(codebuddy.authState).toBe('logged_in');
    expect(codebuddy.models).toBeUndefined();
    expect(codebuddyListModels).not.toHaveBeenCalled();
  });

  it('skips listModels for logged-out core runtimes under core_when_logged_in while probing logged-in core runtimes', async () => {
    const claudeListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'claude-opus', displayName: 'Claude Opus' }],
    }));
    const codexListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gpt-5', displayName: 'GPT-5' }],
    }));
    const agyListModels = vi.fn(async () => ({
      kind: 'ok' as const,
      models: [{ id: 'gemini-4', displayName: 'Gemini 4' }],
    }));

    const stubAbsent = Object.fromEntries(
      MANAGED_INSTALL_RUNTIME_IDS.map((id) => [
        id,
        {
          id,
          installation: async () => ({ kind: 'not_found' as const, checked: [] }),
        },
      ]),
    );

    const entries = await probeAllManagedRuntimes({
      includeModels: true,
      catalogPolicy: 'core_when_logged_in',
      runtimes: {
        ...stubAbsent,
        claude: {
          id: 'claude',
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/usr/local/bin/claude',
            version: '1.0.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: claudeListModels,
        } as never,
        codex: {
          id: 'codex',
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/usr/local/bin/codex',
            version: '1.0.0',
          }),
          authStatus: async () => ({ kind: 'logged_out' as const }),
          listModels: codexListModels,
        } as never,
        antigravity: {
          id: 'antigravity',
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/usr/local/bin/agy',
            version: '1.0.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: agyListModels,
        } as never,
      },
    });

    const claude = entries.find((e) => e.runtime === 'claude');
    const codex = entries.find((e) => e.runtime === 'codex');
    const agy = entries.find((e) => e.runtime === 'antigravity');

    expect(claude?.models?.map((m) => m.id)).toEqual(['claude-opus']);
    expect(claudeListModels).toHaveBeenCalledTimes(1);

    expect(codex?.authState).toBe('logged_out');
    expect(codex?.models).toBeUndefined();
    expect(codexListModels).not.toHaveBeenCalled();

    expect(agy?.models?.map((m) => m.id)).toEqual(['gemini-4']);
    expect(agyListModels).toHaveBeenCalledTimes(1);
  });

  it('maps raw listModels entries for account model reporting with trim and 200-model cap', () => {
    const raw = [
      {
        id: ' hy4std ',
        displayName: 'Hy4 Std',
        effortLevels: ['low', 'high'],
        defaultEffort: 'low',
      },
      { id: '   ' },
      { id: 'hy4flash-free', displayName: 'Hy4 Flash' },
    ];
    const models = mapRuntimeModels('codebuddy', raw);
    expect(models.map((m) => m.id)).toEqual(['hy4std', 'hy4flash-free']);
    expect(models[0]).toMatchObject({ id: 'hy4std', name: 'Hy4 Std' });
    expect(models[0]?.thinkingLevels).toEqual(['low', 'high']);

    const many = Array.from({ length: 260 }, (_, i) => ({
      id: `m-${i}`,
      displayName: `Model ${i}`,
    }));
    expect(mapRuntimeModels('codebuddy', many)).toHaveLength(200);
  });
});
