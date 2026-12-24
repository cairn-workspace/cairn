import type { CairnMachine, MachineVendorAccounts } from "../api/types";

export interface PartitionedMachineVendors {
  managed: [string, MachineVendorAccounts][];
  unmanaged: [string, MachineVendorAccounts][];
}

export function partitionMachineVendors(machine: CairnMachine): PartitionedMachineVendors {
  const accounts = machine.capabilities?.accounts;
  if (!accounts) return { managed: [], unmanaged: [] };

  const managed: [string, MachineVendorAccounts][] = [];
  const unmanaged: [string, MachineVendorAccounts][] = [];

  for (const [vendor, slot] of Object.entries(accounts)) {
    if (!slot) continue;
    if (slot.accounts && slot.accounts.length > 0) {
      managed.push([vendor, slot]);
    } else if (slot.detected?.identity) {
      unmanaged.push([vendor, slot]);
    }
  }

  return { managed, unmanaged };
}
