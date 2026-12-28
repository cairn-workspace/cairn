import { type AccountVendor, isRecord, quotaGroupOfModel } from '@cairn/shared';
import { nowMs } from '../../lib/ids.js';

const MODEL_INELIGIBILITY_TTL_MS = 6 * 60 * 60_000;
const MODEL_MISMATCH_TEXT_RE = /could not confirm model|model_mismatch/i;

const ineligibleUntilByKey = new Map<string, number>();

function modelScopeKey(vendor: AccountVendor, model: string | undefined): string {
  const trimmed = model?.trim().toLowerCase();
  if (trimmed && trimmed.length > 0) return `model:${trimmed}`;
  const group = quotaGroupOfModel(vendor, model);
  return `group:${group ?? 'default'}`;
}

function ineligibilityKey(input: {
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
  readonly model?: string | undefined;
}): string {
  return `${input.machineId}:${input.vendor}:${input.accountId}:${modelScopeKey(input.vendor, input.model)}`;
}

export function isModelConfirmationMismatchError(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  if (
    payload.code === 'model_confirmation_failed' ||
    payload.failure === 'model_confirmation_failed' ||
    payload.reason === 'model_mismatch'
  ) {
    return true;
  }
  for (const field of [payload.reason, payload.message, payload.error]) {
    if (typeof field === 'string' && MODEL_MISMATCH_TEXT_RE.test(field)) {
      return true;
    }
  }
  return false;
}

export function markAccountModelIneligible(input: {
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
  readonly model?: string | undefined;
  readonly now?: number | undefined;
}): void {
  const now = input.now ?? nowMs();
  ineligibleUntilByKey.set(ineligibilityKey(input), now + MODEL_INELIGIBILITY_TTL_MS);
}

export function isAccountModelIneligible(input: {
  readonly machineId: string;
  readonly vendor: AccountVendor;
  readonly accountId: string;
  readonly model?: string | undefined;
  readonly now?: number | undefined;
}): boolean {
  const key = ineligibilityKey(input);
  const until = ineligibleUntilByKey.get(key);
  if (until === undefined) return false;
  const now = input.now ?? nowMs();
  if (until <= now) {
    ineligibleUntilByKey.delete(key);
    return false;
  }
  return true;
}

export function clearAccountModelIneligibility(filter?: {
  readonly machineId?: string | undefined;
  readonly vendor?: AccountVendor | undefined;
  readonly accountId?: string | undefined;
}): void {
  if (filter === undefined) {
    ineligibleUntilByKey.clear();
    return;
  }
  for (const key of ineligibleUntilByKey.keys()) {
    const [machineId, vendor, accountId] = key.split(':');
    if (filter.machineId !== undefined && machineId !== filter.machineId) continue;
    if (filter.vendor !== undefined && vendor !== filter.vendor) continue;
    if (filter.accountId !== undefined && accountId !== filter.accountId) continue;
    ineligibleUntilByKey.delete(key);
  }
}
