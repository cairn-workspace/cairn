import type { InstallationSnapshot } from '@botiverse/oar';
import {
  ACP_PUBLIC_REGISTRY_PRESETS,
  MANAGED_INSTALL_RUNTIME_IDS,
  type ManagedInstallRuntime,
  normalizeManagedUpdateRuntime,
  OAR_HARNESS_CATALOG,
  OAR_MANAGED_HARNESSES,
  type OarManagedHarnessRuntime,
} from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  createOarRuntimeClientFor,
  getManagedOarRuntime,
  installManagedRuntime,
  type ManagedRuntimeLike,
  probeAllManagedRuntimes,
  probeManagedRuntime,
  resolveDefaultCybionRuntime,
} from '../src/index.js';

function makeStubRuntime(
  id: string,
  state: {
    installation: InstallationSnapshot;
    installCalls?: number;
    afterInstall?: InstallationSnapshot;
    installThrows?: string;
    authKind?: 'logged_in' | 'logged_out' | 'unknown';
    withInstall?: boolean;
  },
): ManagedRuntimeLike {
  let current = state.installation;
  const rt: ManagedRuntimeLike = {
    id,
    async installation() {
      return current;
    },
    ...(state.authKind !== undefined
      ? {
          authStatus: (async () => {
            if (state.authKind === 'logged_in') {
              return { kind: 'logged_in', account: { label: 'Fake Test User' } };
            }
            if (state.authKind === 'logged_out') {
              return { kind: 'logged_out' };
            }
            return { kind: 'unknown' };
          }) as NonNullable<ManagedRuntimeLike['authStatus']>,
        }
      : {}),
    ...(state.withInstall !== false
      ? {
          async install() {
            state.installCalls = (state.installCalls ?? 0) + 1;
            if (state.installThrows !== undefined) {
              throw new Error(state.installThrows);
            }
            if (state.afterInstall !== undefined) {
              current = state.afterInstall;
            }
            return {
              kind: 'installed',
              installation: {
                kind: 'available',
                via: 'executable',
                command: id,
                version: '1.2.3',
              },
              output: 'ok',
            };
          },
        }
      : {}),
  };
  return rt;
}

describe('s157b: community runtimes and Cairn-managed install/probe', () => {
  it('registers all 24 managed runtimes (16 built-in + 8 /community) plus acp', () => {
    expect(OAR_MANAGED_HARNESSES.map((h) => h.id)).toEqual(
      expect.arrayContaining([
        'claude',
        'codex',
        'codebuddy',
        'muse',
        'morph',
        'cybion',
        'dim',
        'bub',
        'minimax-code',
        'fx',
        'vibe',
        'oi',
      ]),
    );
    expect(OAR_MANAGED_HARNESSES).toHaveLength(24);
    expect(OAR_HARNESS_CATALOG.morph.community).toBe(true);
    expect(OAR_HARNESS_CATALOG.cybion.community).toBe(true);
    expect(OAR_HARNESS_CATALOG.dim.community).toBe(true);
    expect(OAR_HARNESS_CATALOG.acp.id).toBe('acp');
    expect(normalizeManagedUpdateRuntime('claude-code')).toBe('claude');
    expect(normalizeManagedUpdateRuntime('codebuddy')).toBe('codebuddy');
    expect(normalizeManagedUpdateRuntime('dim')).toBe('dim');
    expect(ACP_PUBLIC_REGISTRY_PRESETS.length).toBeGreaterThanOrEqual(4);
  });

  it('resolves all 18 managed runtimes including /community (morph, cybion, dim) without throwing', async () => {
    for (const descriptor of OAR_MANAGED_HARNESSES) {
      const id = descriptor.id as OarManagedHarnessRuntime;
      const rt = getManagedOarRuntime(id);
      expect(rt).toBeDefined();
      const client = createOarRuntimeClientFor(id);
      expect(client).toBeDefined();
    }
    const unconfiguredCybion = resolveDefaultCybionRuntime({});
    const snap = await unconfiguredCybion.installation?.();
    expect(snap?.kind).toBe('unsupported');
  });

  it('installManagedRuntime calls OAR install() for not_found runtimes and re-probes to available', async () => {
    const tracker = {
      installation: { kind: 'not_found' } as InstallationSnapshot,
      afterInstall: {
        kind: 'available',
        via: 'executable',
        command: 'codebuddy',
        version: '2.4.0',
      } as InstallationSnapshot,
      installCalls: 0,
      authKind: 'logged_out' as const,
    };
    const stub = makeStubRuntime('codebuddy', tracker);

    const outcome = await installManagedRuntime('codebuddy', {
      runtimes: { codebuddy: stub },
      now: () => 1_700_000_000_000,
    });

    expect(outcome.ok).toBe(true);
    expect(outcome.action).toBe('installed');
    expect(tracker.installCalls).toBe(1);
    expect(outcome.before.installState).toBe('not_found');
    expect(outcome.after.installState).toBe('available');
    expect(outcome.after.version).toBe('2.4.0');
    expect(outcome.after.authState).toBe('logged_out');
  });

  it('installManagedRuntime returns unsupported cleanly when runtime exposes no install()/upgrade()', async () => {
    const stub = makeStubRuntime('cursor', {
      installation: {
        kind: 'unsupported',
        code: 'dependency_missing',
        reason: 'needs @cursor/sdk',
      },
      withInstall: false,
    });

    const outcome = await installManagedRuntime('cursor', {
      runtimes: { cursor: stub },
    });

    expect(outcome.ok).toBe(false);
    expect(outcome.action).toBe('unsupported');
    expect(outcome.error).toContain('does not expose');
  });

  it('probeAllManagedRuntimes returns an entry for every managed runtime', async () => {
    const overrides: Partial<Record<ManagedInstallRuntime, ManagedRuntimeLike>> = {};
    for (const id of MANAGED_INSTALL_RUNTIME_IDS) {
      overrides[id] = makeStubRuntime(id, {
        installation: {
          kind: 'available',
          via: 'executable',
          command: id,
          version: '1.0.0',
        },
        authKind: 'logged_in',
      });
    }
    const entries = await probeAllManagedRuntimes({ runtimes: overrides, now: () => 42 });
    expect(entries).toHaveLength(25);
    expect(
      entries.every((e) => e.installState === 'available' && e.authState === 'logged_in'),
    ).toBe(true);
    const single = await probeManagedRuntime('dim', { runtimes: overrides, now: () => 42 });
    expect(single.runtime).toBe('dim');
    expect(single.accountLabel).toBe('Fake Test User');
  });
});
