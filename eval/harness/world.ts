import { setCoordinatorWake } from '../../apps/server/src/services/coordinator/coordinator-context.js';

export function activateInServer(): void {
  setCoordinatorWake(() => {});
}

export function deactivateInServer(): void {
  setCoordinatorWake(() => {});
}
