import type { RunnerAccountChangeResult } from '@cairn/shared';
import { classifyAccountChangeRefusal } from '../runtime/oar/runner-accounts/limit-reset.js';
import { isRunnerAccountVendor, type RunnerAccountVendor } from '../runtime/oar/runner-accounts.js';

export interface AccountChangeRunnerDeps {
  readonly logger: { machine(message: string): void };
  readonly presence: {
    getActiveConnectionId(): string | undefined;
    sendPresence(connectionId: string): Promise<void>;
  };
  readonly client: {
    accountChangeReply(
      requestId: string,
      payload: { connectionId: string; result: RunnerAccountChangeResult },
      signal: AbortSignal,
    ): Promise<unknown>;
  };
  readonly signal: AbortSignal;
}

export async function runAccountChange(
  deps: AccountChangeRunnerDeps,
  event: { readonly vendor: string; readonly requestId?: string | undefined },
  label: string,
  apply: (vendor: RunnerAccountVendor) => boolean | undefined | Promise<void>,
  options?: { readonly awaitPresence?: boolean },
): Promise<void> {
  let result: RunnerAccountChangeResult;
  try {
    if (!isRunnerAccountVendor(event.vendor)) {
      throw new Error(`${event.vendor} accounts are not kept on runners`);
    }
    result =
      (await apply(event.vendor)) === false
        ? { status: 'refused', refusal: 'not-applied', detail: 'No such account on this runner.' }
        : { status: 'done' };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    deps.logger.machine(`account ${label} failed: ${detail}`);
    result = {
      status: 'refused',
      refusal: classifyAccountChangeRefusal(error),
      detail: detail.slice(0, 500),
    };
  }
  const connectionId = deps.presence.getActiveConnectionId();
  if (connectionId === undefined) return;
  if (options?.awaitPresence === true) {
    await deps.presence.sendPresence(connectionId).catch(() => {});
  } else {
    void deps.presence.sendPresence(connectionId);
  }
  if (event.requestId === undefined) return;
  await deps.client
    .accountChangeReply(event.requestId, { connectionId, result }, deps.signal)
    .catch((error: unknown) => {
      const detail = error instanceof Error ? error.message : String(error);
      deps.logger.machine(`account ${label} confirmation failed: ${detail}`);
    });
}
