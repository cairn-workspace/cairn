import type { AccountVendor, MachineAccountEntry } from '@cairn/shared';
import type { machine } from '../../db/schema.js';
import type { AppContext } from '../../system/context.js';
import { writeCoordinatorAccountSwitchedNotice } from './account-switch-effects.js';
import { publishTeamAccountSwitchEvent } from './automatic-account-switch-records.js';

type MachineRow = typeof machine.$inferSelect;

export interface PendingConfirmedAccountSwitchNotice {
  readonly teamId: string;
  readonly machineId: string;
  readonly machineName: string;
  readonly vendor: AccountVendor;
  readonly fromAccountId: string;
  readonly fromLabel: string;
  readonly toAccountId: string;
  readonly toLabel: string;
  readonly movedSessionIds: readonly string[];
  readonly machineRow: MachineRow;
  readonly nextAccount: MachineAccountEntry;
  readonly summary?: string | undefined;
  readonly limitedModel?: string | undefined;
  readonly limitReason?: string | undefined;
}

const pendingConfirmedNoticesByCtx = new WeakMap<
  AppContext,
  Map<string, PendingConfirmedAccountSwitchNotice>
>();

function pendingNoticesFor(ctx: AppContext): Map<string, PendingConfirmedAccountSwitchNotice> {
  let map = pendingConfirmedNoticesByCtx.get(ctx);
  if (map === undefined) {
    map = new Map();
    pendingConfirmedNoticesByCtx.set(ctx, map);
  }
  return map;
}

function noticeKey(sessionId: string, runEpoch: number): string {
  return `${sessionId}:${runEpoch}`;
}

export function isSwitchConfirmationProgressRecordKind(kind: string): boolean {
  switch (kind) {
    case 'assistant':
    case 'thinking':
    case 'tool':
    case 'question':
    case 'approval':
    case 'usage':
    case 'checkpoint':
      return true;
    default:
      return false;
  }
}

export function registerPendingConfirmedAccountSwitchNotice(
  ctx: AppContext,
  sessionId: string,
  runEpoch: number,
  notice: PendingConfirmedAccountSwitchNotice,
): void {
  pendingNoticesFor(ctx).set(noticeKey(sessionId, runEpoch), notice);
}

export function takePendingConfirmedAccountSwitchNotice(
  ctx: AppContext,
  sessionId: string,
  runEpoch: number,
): PendingConfirmedAccountSwitchNotice | undefined {
  const map = pendingConfirmedNoticesByCtx.get(ctx);
  if (map === undefined) return undefined;
  const key = noticeKey(sessionId, runEpoch);
  const existing = map.get(key);
  if (existing !== undefined) {
    map.delete(key);
  }
  return existing;
}

export function emitConfirmedAccountSwitchNotice(
  ctx: AppContext,
  notice: PendingConfirmedAccountSwitchNotice,
): void {
  publishTeamAccountSwitchEvent(ctx, {
    teamId: notice.teamId,
    machineId: notice.machineId,
    vendor: notice.vendor,
    fromAccountId: notice.fromAccountId,
    toAccountId: notice.toAccountId,
    state: 'switched',
    automatic: true,
    sessionIds: [...notice.movedSessionIds],
  });

  try {
    writeCoordinatorAccountSwitchedNotice(ctx, {
      teamId: notice.teamId,
      machineId: notice.machineId,
      machineName: notice.machineName,
      vendor: notice.vendor,
      fromLabel: notice.fromLabel,
      toLabel: notice.toLabel,
      automatic: true,
      moved: notice.movedSessionIds.length,
      fromAccountId: notice.fromAccountId,
      machineRow: notice.machineRow,
      nextAccount: notice.nextAccount,
      ...(notice.summary !== undefined ? { summary: notice.summary } : {}),
      ...(notice.limitedModel !== undefined ? { limitedModel: notice.limitedModel } : {}),
      ...(notice.limitReason !== undefined ? { limitReason: notice.limitReason } : {}),
    });
  } catch (err) {
    ctx.logger?.warn(
      { err, machineId: notice.machineId },
      'failed to write account_switched notice',
    );
  }
}

export function confirmPendingAccountSwitchNotice(
  ctx: AppContext,
  sessionId: string,
  runEpoch: number,
): boolean {
  const notice = takePendingConfirmedAccountSwitchNotice(ctx, sessionId, runEpoch);
  if (notice === undefined) return false;
  emitConfirmedAccountSwitchNotice(ctx, notice);
  return true;
}
