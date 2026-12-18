import type { MachineView } from '../api/machine-view.js';

export function envPillLabel(
  modelName: string | null,
  onlineMachines: readonly Pick<MachineView, 'displayName'>[],
): string {
  const [first] = onlineMachines;
  const machine =
    first === undefined
      ? null
      : onlineMachines.length === 1
        ? first.displayName
        : `${first.displayName} +${onlineMachines.length - 1}`;
  return [modelName, machine].filter((part): part is string => part !== null).join(' · ');
}
