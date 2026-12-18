import type { MachineRecord } from '@cairn/shared';
import { machineDisplayName } from '@cairn/shared/machine-display-name';

export type MachineView = Omit<MachineRecord, 'name'> & {
  displayName: string;
  registeredName: string;
};

export function toMachineView(record: MachineRecord): MachineView {
  const { name, ...rest } = record;
  return { ...rest, displayName: machineDisplayName(record), registeredName: name };
}
