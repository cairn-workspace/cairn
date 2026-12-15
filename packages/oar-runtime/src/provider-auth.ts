import {
  type AvailableInstallation,
  createOpencodeProviderAuth,
  createPiCliProviderAuth,
  createQwenProviderAuth,
  type InventoryOptions,
  type OpencodeProviderAuth,
  type OpencodeProviderAuthOptions,
  type PiCliProviderAuth,
  type ProviderAuthStatus,
  type QwenProvider,
  type QwenProviderAuth,
  type QwenProviderAuthOptions,
  type QwenProviderConnectOptions,
  type QwenProviderConnectResult,
  type Runtime,
  type SessionOptions,
  type SkillEntry,
} from './runtimes.js';

export interface OpencodeAuthProbeResult {
  readonly kind: 'logged_in' | 'logged_out';
  readonly account?: {
    readonly email?: string;
    readonly displayName?: string;
    readonly plan?: string;
    readonly expiresAt?: string;
  };
}

export interface ProbeOpencodeProviderAuthOptions extends OpencodeProviderAuthOptions {
  readonly createFacade?: (
    installation: AvailableInstallation,
    options?: OpencodeProviderAuthOptions,
  ) => Promise<OpencodeProviderAuth>;
}

export async function probeOpencodeProviderAuth(
  installation: AvailableInstallation,
  options: ProbeOpencodeProviderAuthOptions = {},
): Promise<OpencodeAuthProbeResult> {
  const { createFacade = createOpencodeProviderAuth, ...facadeOptions } = options;
  let facade: OpencodeProviderAuth | undefined;
  try {
    facade = await createFacade(installation, {
      idleMs: 0,
      loopback: 'refuse',
      ...facadeOptions,
    });
    const providers = await facade.listProviders({ resolve: false });
    const configured = providers.find((entry) => entry.configured);
    if (configured === undefined) {
      return { kind: 'logged_out' };
    }
    const displayName = configured.label?.trim() || configured.providerId;
    return {
      kind: 'logged_in',
      account: { displayName },
    };
  } catch {
    return { kind: 'logged_out' };
  } finally {
    await facade?.close().catch(() => {});
  }
}

export interface ProbeQwenProviderAuthOptions extends QwenProviderAuthOptions {
  readonly createFacade?: (
    installation: Extract<AvailableInstallation, { readonly via: 'executable' }>,
    options?: QwenProviderAuthOptions,
  ) => Promise<QwenProviderAuth>;
}

export async function probeQwenProviderAuth(
  installation: AvailableInstallation,
  options: ProbeQwenProviderAuthOptions = {},
): Promise<readonly QwenProvider[]> {
  if (installation.via !== 'executable') return [];
  const { createFacade = createQwenProviderAuth, ...facadeOptions } = options;
  try {
    const facade = await createFacade(installation, facadeOptions);
    return await facade.listProviders();
  } catch {
    return [];
  }
}

export async function connectQwenProviderAuth(
  installation: AvailableInstallation,
  connectOptions: QwenProviderConnectOptions,
  options: ProbeQwenProviderAuthOptions = {},
): Promise<QwenProviderConnectResult> {
  if (installation.via !== 'executable') {
    throw new Error('Qwen provider auth requires an executable installation');
  }
  const { createFacade = createQwenProviderAuth, ...facadeOptions } = options;
  const facade = await createFacade(installation, facadeOptions);
  return await facade.connect(connectOptions);
}

export interface ProbePiCliProviderAuthOptions {
  readonly env?: SessionOptions['env'];
  readonly createFacade?: (
    installation: AvailableInstallation,
    options?: { readonly env?: SessionOptions['env'] },
  ) => PiCliProviderAuth;
}

export async function probePiCliProviderAuth(
  installation: AvailableInstallation,
  options: ProbePiCliProviderAuthOptions = {},
): Promise<readonly ProviderAuthStatus[]> {
  const { createFacade = createPiCliProviderAuth, env } = options;
  try {
    const facade = createFacade(installation, env !== undefined ? { env } : undefined);
    const providers = facade.loginProviders();
    const statuses = await Promise.all(
      providers.map((provider) => facade.status(provider.providerId).catch(() => null)),
    );
    return statuses.filter((entry): entry is ProviderAuthStatus => entry?.configured === true);
  } catch {
    return [];
  }
}

export interface RuntimeSkillProbeTarget {
  readonly runtime: Pick<Runtime, 'id' | 'skills'>;
  readonly installation: AvailableInstallation;
}

export interface DiscoveredRuntimeSkills {
  readonly names: readonly string[];
  readonly entries: readonly SkillEntry[];
}

export async function discoverRuntimeSkills(
  targets: readonly RuntimeSkillProbeTarget[],
  options: InventoryOptions = {},
): Promise<DiscoveredRuntimeSkills> {
  const byName = new Map<string, SkillEntry>();
  await Promise.all(
    targets.map(async ({ runtime, installation }) => {
      if (typeof runtime.skills !== 'function') return;
      try {
        const result = await runtime.skills(installation, options);
        if (result.kind !== 'ok') return;
        for (const entry of result.items) {
          const name = entry.name.trim();
          if (name === '' || byName.has(name)) continue;
          byName.set(name, entry);
        }
      } catch {
        return;
      }
    }),
  );
  const names = [...byName.keys()].sort((a, b) => a.localeCompare(b));
  const entries = names
    .map((name) => byName.get(name))
    .filter((entry): entry is SkillEntry => entry !== undefined);
  return { names, entries };
}
