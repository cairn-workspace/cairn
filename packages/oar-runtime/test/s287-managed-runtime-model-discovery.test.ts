import {
  MANAGED_CLI_DESCRIPTORS,
  MANAGED_INSTALL_RUNTIME_IDS,
  type ManagedInstallRuntime,
  OAR_MANAGED_HARNESSES,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  ensureStandardCliPathsInEnv,
  probeAllManagedRuntimes,
  probeManagedRuntime,
} from '../src/harnesses/managed-install.js';

describe('s287 managed runtime model discovery across all 24 OAR harnesses', () => {
  it('runs authStatus and listModels concurrently after installation succeeds', async () => {
    let active = 0;
    let maxActive = 0;
    const gate = (): Promise<void> =>
      new Promise((resolve) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        setTimeout(() => {
          active -= 1;
          resolve();
        }, 40);
      });

    const stubRuntime = {
      installation: async () => ({
        kind: 'available' as const,
        via: 'executable' as const,
        command: '/home/linuxbrew/.linuxbrew/bin/codebuddy',
        version: '2.190.0',
      }),
      authStatus: async () => {
        await gate();
        return { kind: 'logged_in' as const, source: 'codebuddy stream-json initialize.account' };
      },
      listModels: async () => {
        await gate();
        return {
          kind: 'ok' as const,
          models: [
            { id: 'hy4flash-free', displayName: 'Hy4 flash' },
            { id: 'hy4flash', displayName: 'Hy4 flash' },
            { id: 'hy4std', displayName: 'Hy4' },
          ],
        };
      },
    };

    const entry = await probeManagedRuntime('codebuddy', {
      includeModels: true,
      forceRefresh: true,
      timeoutMs: 5_000,
      runtimes: { codebuddy: stubRuntime as never },
    });

    expect(entry.installState).toBe('available');
    expect(entry.version).toBe('2.190.0');
    expect(entry.authState).toBe('logged_in');
    expect(entry.models?.map((m) => ({ id: m.id, name: m.name }))).toEqual([
      { id: 'hy4flash-free', name: 'Hy4 flash Free' },
      { id: 'hy4flash', name: 'Hy4 flash' },
      { id: 'hy4std', name: 'Hy4' },
    ]);
    expect(maxActive).toBe(2);
  });

  it('probes models for every available harness in OAR_MANAGED_HARNESSES when includeModels is true', async () => {
    const overrides = Object.fromEntries(
      [...OAR_MANAGED_HARNESSES, ...MANAGED_CLI_DESCRIPTORS].map((descriptor) => {
        const id = descriptor.id as ManagedInstallRuntime;
        return [
          id,
          {
            installation: async () => ({
              kind: 'available' as const,
              via: 'executable' as const,
              command: `/home/linuxbrew/.linuxbrew/bin/${descriptor.cliCommand}`,
              version: '1.0.0',
            }),
            authStatus: async () => ({ kind: 'logged_in' as const }),
            listModels: async () => ({
              kind: 'ok' as const,
              models: [
                {
                  id: id === 'codebuddy' ? 'hy4flash-free' : `${id}-default`,
                  displayName: id === 'codebuddy' ? 'Hy4 flash' : `${descriptor.label} Default`,
                },
              ],
            }),
          },
        ];
      }),
    );

    const entries = await probeAllManagedRuntimes({
      includeModels: true,
      forceRefresh: true,
      runtimes: overrides as never,
    });

    expect(entries).toHaveLength(MANAGED_INSTALL_RUNTIME_IDS.length);
    for (const entry of entries) {
      expect(entry.installState).toBe('available');
      expect(entry.authState).toBe('logged_in');
      expect(entry.models?.length).toBeGreaterThan(0);
    }
    const codebuddy = entries.find((entry) => entry.runtime === 'codebuddy');
    expect(codebuddy?.models?.some((m) => m.id === 'hy4flash-free')).toBe(true);
  });

  it('normalizes ACP effort aliases so a level set is not silently dropped', async () => {
    const entry = await probeManagedRuntime('codebuddy', {
      includeModels: true,
      forceRefresh: true,
      timeoutMs: 5_000,
      runtimes: {
        codebuddy: {
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/home/linuxbrew/.linuxbrew/bin/codebuddy',
            version: '2.190.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: async () => ({
            kind: 'ok' as const,
            models: [
              {
                id: 'with-none',
                displayName: 'With none',
                effortLevels: ['none', 'high'],
                defaultEffort: 'high',
              },
              {
                id: 'only-none',
                displayName: 'Only none',
                effortLevels: ['none'],
                defaultEffort: 'swift',
              },
            ],
          }),
        } as never,
      },
    });
    expect(entry.models?.find((m) => m.id === 'with-none')?.thinkingLevels).toEqual([
      'off',
      'high',
    ]);
    expect(entry.models?.find((m) => m.id === 'only-none')?.thinkingLevels).toEqual(['off']);
    expect(entry.models?.find((m) => m.id === 'with-none')?.thinkingDefault).toBe('high');
    expect(entry.models?.find((m) => m.id === 'only-none')?.thinkingDefault).toBeUndefined();
  });

  it('tells a model whose effort menu the runtime could not read from one that has none', async () => {
    const entry = await probeManagedRuntime('codebuddy', {
      includeModels: true,
      forceRefresh: true,
      timeoutMs: 5_000,
      runtimes: {
        codebuddy: {
          installation: async () => ({
            kind: 'available' as const,
            via: 'executable' as const,
            command: '/home/linuxbrew/.linuxbrew/bin/codebuddy',
            version: '2.190.0',
          }),
          authStatus: async () => ({ kind: 'logged_in' as const }),
          listModels: async () => ({
            kind: 'ok' as const,
            models: [
              { id: 'none', displayName: 'No effort' },
              {
                id: 'unread',
                displayName: 'Unread',
                effortUnavailableReason:
                  'Native model selection did not return a confirmed effort menu.',
              },
            ],
          }),
        } as never,
      },
    });
    expect(entry.models?.find((m) => m.id === 'none')).toEqual({ id: 'none', name: 'No effort' });
    expect(entry.models?.find((m) => m.id === 'unread')).toEqual({
      id: 'unread',
      name: 'Unread',
      thinkingUnknown: true,
    });
  });

  it('appends Linuxbrew and macOS Homebrew bin directories to minimal systemd PATH', () => {
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin',
      HOME: '/home/alice',
    };
    const updated = ensureStandardCliPathsInEnv(env);
    expect(updated).toContain('/home/linuxbrew/.linuxbrew/bin');
    expect(updated).toContain('/opt/homebrew/bin');
  });
});
