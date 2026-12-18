import { COORDINATOR_NOT_READY } from '@cairn/shared';
import { toast } from '../components/ui/toaster.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { ApiError } from './api-error.js';

export function isCoordinatorNotReady(error: unknown): boolean {
  return error instanceof ApiError && error.reason === COORDINATOR_NOT_READY;
}

export function toastCoordinatorNotReady(
  title: string,
  hint: string,
  error?: unknown,
  action?: { label: string; onClick: () => void },
): void {
  markErrorSurfaced(error);
  toast.error(title, {
    id: 'coordinator-not-ready',
    description: hint,
    ...(action !== undefined ? { action } : {}),
  });
}
