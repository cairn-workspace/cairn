import {
  ACCOUNT_VENDOR_NAMES,
  accountSwitchedContentSchema,
  quotaExhaustedContentSchema,
} from '@cairn/shared';

interface AccountNote {
  kind: 'note';
  text: string;
  vars: Record<string, string>;
  machineVars?: Record<string, string>;
}

export function accountNoteOf(content: unknown): AccountNote | null {
  const switched = accountSwitchedContentSchema.safeParse(content);
  if (switched.success) {
    const row = switched.data;
    return {
      kind: 'note',
      text: row.automatic
        ? '{host} 的 {vendor} {from} 额度用完，已自动切换到 {to}'
        : row.moved > 0
          ? '你把 {host} 的 {vendor} 切换到 {to}，{n} 个任务已在 {to} 上继续'
          : '你把 {host} 的 {vendor} 切换到 {to}',
      vars: {
        host: row.machineName,
        vendor: ACCOUNT_VENDOR_NAMES[row.vendor],
        from: row.fromLabel,
        to: row.toLabel,
        n: String(row.moved),
      },
      machineVars: { host: row.machineId },
    };
  }
  const exhausted = quotaExhaustedContentSchema.safeParse(content);
  if (!exhausted.success) return null;
  const row = exhausted.data;
  return {
    kind: 'note',
    text:
      row.exhaustedAccountLabel !== undefined
        ? '{vendor} {account} 额度用完，{n} 个任务已暂停'
        : '{vendor} 全部账号已用完，{n} 个任务已暂停',
    vars: {
      vendor: ACCOUNT_VENDOR_NAMES[row.vendor],
      account: row.exhaustedAccountLabel ?? '',
      n: String(row.pausedTasks),
    },
  };
}
