import type { ClaudeCodeReport, MachineCapabilities, MachineRuntime } from '@cairn/shared';

export interface MachineRuntimeFacts {
  claudeCodeReport: Pick<ClaudeCodeReport, 'installed'> | null;
  capabilities: Pick<
    MachineCapabilities,
    'devin' | 'antigravity' | 'runtimes' | 'osPlatform' | 'confinement'
  > | null;
}

export function machineRuntimeAvailable(
  machineRow: MachineRuntimeFacts,
  runtime: MachineRuntime,
): boolean {
  if (runtime === 'pi') return true;
  const invRuntimeId = runtime === 'claude-code' ? 'claude' : runtime;
  const invEntry = machineRow.capabilities?.runtimes?.find(
    (entry) => entry.runtime === invRuntimeId,
  );
  if (invEntry !== undefined) {
    return invEntry.installState === 'available';
  }
  if (runtime === 'devin') return machineRow.capabilities?.devin?.installed === true;
  if (runtime === 'antigravity') return machineRow.capabilities?.antigravity?.installed === true;
  return machineRow.claudeCodeReport?.installed === true;
}
