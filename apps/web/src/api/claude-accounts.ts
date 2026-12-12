import type { MachineRecord } from '@cairn/shared';

export type AccountVendor = 'claude' | 'codex' | 'grok' | 'devin' | 'antigravity';

export type ProviderRuntime = 'claude-code' | 'codex' | 'pi' | 'devin' | 'antigravity';
export type ProviderLogin = 'logged-in' | 'logged-out' | 'unknown';

export interface MachineProvider {
  runtime: ProviderRuntime;
  login: ProviderLogin;
  plan: string | null;
  version: string | null;
  loginCommand: string | null;
  enabled: boolean;
  observedAt: number;
}

export type MachineWithProviders = Pick<
  MachineRecord,
  'id' | 'name' | 'online' | 'capabilities'
> & {
  enabledRuntimes: readonly string[];
  providers?: MachineProvider[];
};
