import type { MachineCapabilities } from '@cairn/shared';
import { machineDisplayName } from '@cairn/shared/machine-display-name';

export function machineRowDisplayName(row: {
  name: string;
  capabilities?: MachineCapabilities | null;
}): string {
  return machineDisplayName({ name: row.name, capabilities: row.capabilities });
}
