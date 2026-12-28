import type { AccountVendor, MachineAccountEntry } from '@cairn/shared';
import type { AppContext } from '../../context.js';
import type { machine } from '../../db/schema.js';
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

const pendingConfirmedNotices = new Map<string, PendingConfirmedAccountSwitchNotice>();

function noticeKey(sessionId: string, runEpoch: number): string {
  return `${sessionId}:${runEpoch}`;
}

const PROGRESS_RECORD_KINDS = new Set<string>([
  'assistant',
  'thinking',
  'tool',
  'question',
  'approval',
  'usage',
  'checkpoint',
]);

export function isSwitchConfirmationProgressRecordKind(kind: string): boolean {
  return PROGRESS_RECORD_KINDS.has(kind);
}

export function registerPendingConfirmedAccountSwitchNotice(
  sessionId: string,
  runEpoch: number,
  notice: PendingConfirmedAccountSwitchNotice,
): void {
  pendingConfirmedNotices.set(noticeKey(sessionId, runEpoch), notice);
}

export function takePendingConfirmedAccountSwitchNotice(
  sessionId: string,
  runEpoch: number,
): PendingConfirmedAccountSwitchNotice | undefined {
  const key = noticeKey(sessionId, runEpoch);
  const existing = pendingConfirmedNotices.get(key);
  if (existing !== undefined) {
    pendingConfirmedNotices.delete(key);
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
  const notice = takePendingConfirmedAccountSwitchNotice(sessionId, runEpoch);
  if (notice === undefined) return false;
  emitConfirmedAccountSwitchNotice(ctx, notice);
  return true;
}
