import {
  type AgySessionlessOperations,
  createAgySessionlessOperations,
  type SessionlessRuntime,
} from '@cairn/oar-runtime';
import type { MachineCapabilities } from '@cairn/shared';
import type { OarPresenceCapabilities } from './presence-capabilities.js';

export interface RunnerInventorySnapshot {
  readonly capabilities: OarPresenceCapabilities;
  readonly accounts: MachineCapabilities['accounts'];
  readonly probeSpawnsLastHour: number;
}

export interface RunnerInventoryProbeOptions {
  readonly collectCapabilities: (options?: {
    readonly force?: boolean;
  }) => Promise<OarPresenceCapabilities>;
  readonly collectAccounts?: (options?: {
    readonly force?: boolean;
  }) => Promise<MachineCapabilities['accounts']>;
  readonly sessionlessRuntime?: SessionlessRuntime;
  readonly onError?: (source: 'capabilities' | 'accounts', error: unknown) => void;
}

export interface RunnerInventoryProbe {
  readonly sessionless: AgySessionlessOperations;
  collect(options?: { readonly force?: boolean }): Promise<RunnerInventorySnapshot>;
}

const EMPTY_CAPABILITIES: OarPresenceCapabilities = {
  probeSpawnsLastHour: 0,
};

export function createRunnerInventoryProbe(
  options: RunnerInventoryProbeOptions,
): RunnerInventoryProbe {
  const sessionless = createAgySessionlessOperations(options.sessionlessRuntime);

  return {
    sessionless,
    async collect(collectOpts?: { readonly force?: boolean }): Promise<RunnerInventorySnapshot> {
      const [capabilitiesResult, accountsResult] = await Promise.allSettled([
        options.collectCapabilities(collectOpts),
        options.collectAccounts ? options.collectAccounts(collectOpts) : Promise.resolve(undefined),
      ]);

      let capabilities: OarPresenceCapabilities = EMPTY_CAPABILITIES;
      if (capabilitiesResult.status === 'fulfilled') {
        capabilities = capabilitiesResult.value;
      } else {
        options.onError?.('capabilities', capabilitiesResult.reason);
      }

      let accounts: MachineCapabilities['accounts'];
      if (accountsResult.status === 'fulfilled') {
        accounts = accountsResult.value;
      } else {
        options.onError?.('accounts', accountsResult.reason);
      }

      return {
        capabilities,
        accounts,
        probeSpawnsLastHour: capabilities.probeSpawnsLastHour ?? 0,
      };
    },
  };
}
