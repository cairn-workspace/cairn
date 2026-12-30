import {
  type ClaudeCodeReport,
  type HarnessRuntime,
  type MachineCapabilities,
  type MachineRuntime,
  toHarnessRuntime,
} from '@cairn/shared';

export interface MachineRuntimeFacts {
  claudeCodeReport: Pick<ClaudeCodeReport, 'installed'> | null;
  capabilities: Pick<
    MachineCapabilities,
    'devin' | 'antigravity' | 'acp' | 'runtimes' | 'osPlatform' | 'confinement'
  > | null;
}

export function machineRuntimeAvailable(
  machineRow: MachineRuntimeFacts,
  runtime: MachineRuntime | HarnessRuntime,
): boolean {
  const harness = toHarnessRuntime(runtime);
  if (harness === 'pi') return true;
  if (harness !== null) {
    const entry = machineRow.capabilities?.runtimes?.find((item) => item.runtime === harness);
    if (entry !== undefined) {
      return entry.installState === 'available';
    }
  }
  if (harness === 'devin') return machineRow.capabilities?.devin?.installed === true;
  if (harness === 'antigravity') return machineRow.capabilities?.antigravity?.installed === true;
  if (harness === 'acp') {
    return (
      machineRow.capabilities?.acp?.agents.some((agent) => agent.status === 'available') === true
    );
  }
  if (harness === 'claude') return machineRow.claudeCodeReport?.installed === true;
  return false;
}
