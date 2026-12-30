import { accountVendorOfHarnessRuntime, type HarnessRuntime } from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import { isTeamAutomaticAccountSwitchingEnabled } from '../../accounts/providers/account-switch-effects.js';
import { machine } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { isRunnerVendorAccountUsable } from '../../machines/runner-account-eligibility.js';
import type { OarWorkerDispatchDeps } from './oar-worker-dispatch-deps.js';
import {
  type FullMachineRow,
  runnerDispatchAccountEligibility,
  workerAccountOnRunner,
} from './worker-dispatch-runner-selection.js';

export function isBoundAccountReusableOnRunner(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId'>,
  runner: FullMachineRow,
  runtime: HarnessRuntime,
  model: string | undefined,
  accountId: string | undefined,
  now: number,
): { readonly reusable: boolean; readonly hardUnavailable: boolean } {
  const trimmedId = accountId?.trim() || undefined;
  if (trimmedId === undefined) return { reusable: false, hardUnavailable: false };
  const vendor = accountVendorOfHarnessRuntime(runtime);
  if (vendor === null) return { reusable: true, hardUnavailable: false };
  const vendorState = runner.capabilities?.accounts?.[vendor];
  if (vendorState === undefined) {
    const elig = runnerDispatchAccountEligibility(deps, runner, {
      runtime,
      model,
      explicitAccountId: trimmedId,
      now,
    });
    return { reusable: elig.kind === 'eligible', hardUnavailable: elig.kind === 'not_signed_in' };
  }
  const entry = vendorState.accounts.find((a) => a.id === trimmedId);
  if (entry === undefined) {
    return { reusable: false, hardUnavailable: true };
  }
  const scope = { vendor, model };
  if (entry.state === 'signed-out' || entry.state === 'expired' || entry.state === 'suspended') {
    return { reusable: false, hardUnavailable: true };
  }
  const usable = isRunnerVendorAccountUsable(entry, now, scope);
  if (!usable) {
    return { reusable: false, hardUnavailable: false };
  }
  if (entry.paused) {
    const hasUnpausedUsableSpare = vendorState.accounts.some(
      (candidate) =>
        candidate.id !== entry.id &&
        !candidate.paused &&
        isRunnerVendorAccountUsable(candidate, now, scope),
    );
    if (hasUnpausedUsableSpare) {
      return { reusable: false, hardUnavailable: true };
    }
  }
  return { reusable: true, hardUnavailable: false };
}

export function shouldResetWarmIdleForBoundAccount(
  deps: Pick<OarWorkerDispatchDeps, 'db' | 'teamId' | 'store'>,
  input: {
    readonly machineId: string;
    readonly runtime: HarnessRuntime;
    readonly model: string | undefined;
    readonly boundAccountId: string | undefined;
  },
): boolean {
  const boundAccountId = input.boundAccountId?.trim() || undefined;
  if (boundAccountId === undefined || accountVendorOfHarnessRuntime(input.runtime) === null) {
    return false;
  }
  const runnerRow = deps.db
    .select()
    .from(machine)
    .where(and(eq(machine.id, input.machineId), eq(machine.teamId, deps.teamId)))
    .get();
  if (runnerRow === undefined) return false;
  const check = isBoundAccountReusableOnRunner(
    deps,
    runnerRow,
    input.runtime,
    input.model,
    boundAccountId,
    nowMs(),
  );
  if (check.reusable) return false;
  const canSwitch =
    check.hardUnavailable || isTeamAutomaticAccountSwitchingEnabled(deps, deps.teamId);
  if (!canSwitch) return false;
  const nextAccountId = workerAccountOnRunner(deps, runnerRow, input.runtime, input.model);
  return nextAccountId !== undefined && nextAccountId !== boundAccountId;
}
