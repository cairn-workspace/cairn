import type { AccountVendor, ModelSourceRuntime } from '@cairn/shared';
import type { MachineView } from './machine-view.js';

export type { AccountVendor };

export type ProviderRuntime = ModelSourceRuntime;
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
  MachineView,
  'id' | 'displayName' | 'online' | 'capabilities'
> & {
  enabledRuntimes: readonly string[];
  providers?: MachineProvider[];
};
