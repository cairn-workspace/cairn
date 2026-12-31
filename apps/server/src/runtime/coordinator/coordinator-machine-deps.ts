import type { MachineDeps } from '../../machines/machine-deps.js';

export type CoordinatorMachineDepsInput = Omit<MachineDeps, 'workspacesDir'> & {
  workspacesDirOf: () => string;
};

export function coordinatorMachineDeps(input: CoordinatorMachineDepsInput): MachineDeps {
  const { workspacesDirOf, ...rest } = input;
  return {
    ...rest,
    get workspacesDir() {
      return workspacesDirOf();
    },
  };
}
