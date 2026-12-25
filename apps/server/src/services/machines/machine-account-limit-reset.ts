import {
  ACCOUNT_CHANGE_ERRORS,
  ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL,
  type AccountVendor,
  parseStoredCapabilities,
  runnerProtocolOf,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import type { AppContext } from '../../context.js';
import { machine } from '../../db/schema.js';
import { HttpError, notFound } from '../../lib/errors.js';
import { requestRunnerAccountChange } from './runner-account-changes.js';
import { isServerHostMachineId } from './server-host-accounts.js';

interface HubIdempotencyStore {
  readonly done: Set<string>;
  readonly inFlight: Map<string, Promise<{ ok: true }>>;
}

const idempotencyByHub = new WeakMap<object, HubIdempotencyStore>();

function storeForHub(hub: object): HubIdempotencyStore {
  const existing = idempotencyByHub.get(hub);
  if (existing !== undefined) return existing;
  const fresh: HubIdempotencyStore = { done: new Set(), inFlight: new Map() };
  idempotencyByHub.set(hub, fresh);
  return fresh;
}

export async function redeemMachineVendorAccountLimitReset(
  ctx: AppContext,
  input: {
    readonly teamId: string;
    readonly machineId: string;
    readonly vendor: AccountVendor;
    readonly accountId: string;
    readonly idempotencyKey: string;
    readonly resetId?: string;
  },
): Promise<{ ok: true }> {
  if (isServerHostMachineId(input.machineId)) {
    if (ctx.serverAccounts === undefined) throw notFound('server accounts');
    throw new HttpError(
      409,
      'Limit resets are only available on connected runner computers.',
      ACCOUNT_CHANGE_ERRORS.noReset,
    );
  }
  const row = ctx.db
    .select()
    .from(machine)
    .where(
      and(
        eq(machine.id, input.machineId),
        eq(machine.teamId, input.teamId),
        isNull(machine.retiredAt),
      ),
    )
    .get();
  if (!row) throw notFound(`machine ${input.machineId}`);

  if (
    runnerProtocolOf(parseStoredCapabilities(row.capabilities)) <
    ACCOUNT_CHANGE_REPLY_MIN_RUNNER_PROTOCOL
  ) {
    throw new HttpError(
      409,
      'Update Cairn on this runner before redeeming a limit reset.',
      ACCOUNT_CHANGE_ERRORS.runnerOutdated,
    );
  }

  const store = storeForHub(ctx.machineHub);
  const key = `${input.teamId}:${input.machineId}:${input.vendor}:${input.accountId}:${input.idempotencyKey}`;
  if (store.done.has(key)) return { ok: true };
  const active = store.inFlight.get(key);
  if (active !== undefined) return active;

  const task = (async (): Promise<{ ok: true }> => {
    const outcome = await requestRunnerAccountChange(ctx.machineHub, row.id, {
      type: 'machine.account.redeem_limit_reset',
      vendor: input.vendor,
      accountId: input.accountId,
      idempotencyKey: input.idempotencyKey,
      ...(input.resetId !== undefined ? { resetId: input.resetId } : {}),
    });
    if (outcome.status === 'offline') {
      throw new HttpError(503, 'This computer is offline.');
    }
    if (outcome.status === 'unconfirmed') {
      throw new HttpError(
        409,
        'The runner did not confirm the limit reset.',
        ACCOUNT_CHANGE_ERRORS.unconfirmed,
      );
    }
    if (outcome.status === 'refused') {
      const code =
        outcome.refusal === 'no-reset'
          ? ACCOUNT_CHANGE_ERRORS.noReset
          : outcome.refusal === 'consent-required'
            ? ACCOUNT_CHANGE_ERRORS.consentRequired
            : ACCOUNT_CHANGE_ERRORS.notApplied;
      throw new HttpError(409, outcome.detail, code);
    }
    store.done.add(key);
    return { ok: true };
  })();

  store.inFlight.set(key, task);
  try {
    return await task;
  } finally {
    store.inFlight.delete(key);
  }
}
