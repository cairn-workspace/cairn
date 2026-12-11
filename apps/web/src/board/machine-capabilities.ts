import type { ComputerRecord } from '@cairn/shared';
import type { MachineRow } from '../fixtures/records.js';

function hasReadyBrowserNavigate(machine: MachineRow): boolean {
  return (
    machine.capabilities?.machineTools?.some(
      (tool) => tool.name === 'browser_navigate' && tool.ready,
    ) === true
  );
}

export function desktopControlInstalled(
  machine: MachineRow,
  _computer: ComputerRecord | null | undefined,
): boolean {
  return hasReadyBrowserNavigate(machine);
}

export function desktopControlOnline(
  machine: MachineRow,
  computer: ComputerRecord | null | undefined,
): boolean {
  if (machine.online !== true || !hasReadyBrowserNavigate(machine)) return false;
  if (computer != null) return computer.machine.online && computer.state !== 'failed';
  return true;
}
