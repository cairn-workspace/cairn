import type { MachineCapabilities } from '@cairn/shared';
import { createContext } from 'react';

export interface NamedMachine {
  id?: string | null;
  displayName: string;
  online?: boolean | null;
  capabilities?: Pick<
    MachineCapabilities,
    'osPlatform' | 'osDistribution' | 'arch' | 'computerName' | 'hostname'
  > | null;
}

export const MachineIdentityContext = createContext<readonly NamedMachine[]>([]);
