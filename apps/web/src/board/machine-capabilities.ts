import type { ComputerRecord } from '@cairn/shared';
import type { MachineRow } from '../fixtures/records.js';

// A runner that can drive its Coordinator browser reports a ready `browser_navigate` in `capabilities.machineTools`
// (s89 replaced the boolean `ownComputer` / `computer` flags with that list).
function hasReadyBrowserNavigate(machine: MachineRow): boolean {
  return (
    machine.capabilities?.machineTools?.some(
      (tool) => tool.name === 'browser_navigate' && tool.ready,
    ) === true
  );
}

export function desktopControlOnline(
  machine: MachineRow,
  computer: ComputerRecord | null | undefined,
): boolean {
  if (machine.online !== true || !hasReadyBrowserNavigate(machine)) return false;
  if (computer != null) return computer.machine.online && computer.state !== 'failed';
  return true;
}
