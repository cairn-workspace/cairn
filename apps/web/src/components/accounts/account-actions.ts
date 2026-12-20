import type { AccountVendor } from '@cairn/shared';
import { useSyncExternalStore } from 'react';
import {
  type AccountHost,
  type AccountRunningSession,
  type SetActiveAccountResponse,
  useAccountCalls,
  useAccountSwitchSettings,
} from '../../api/runner-accounts.js';
import { useI18n } from '../../i18n/provider.js';
import { toastError, toastSuccess } from '../ui/toaster.js';
import { accountName, VENDOR_MARKS } from './account-vendors.js';

/** The account dialogs any page can open: adding or signing in an account, and the running-task prompt after a switch. */
export type AccountDialog =
  | {
      kind: 'login';
      /** Null lets the owner pick the vendor in the form (the sidebar's 添加账号…). */
      vendor: AccountVendor | null;
      hostId?: string;
      reloginAccountId?: string;
      startAtOnce?: boolean;
    }
  | {
      kind: 'sync';
      vendor: AccountVendor;
      identityKey: string;
    }
  | {
      kind: 'switch-prompt';
      hostId: string;
      hostName: string;
      vendor: AccountVendor;
      prev: string;
      next: string;
      idle: number;
      busy: AccountRunningSession[];
      stuck: AccountRunningSession[];
    };

let current: AccountDialog | null = null;
const listeners = new Set<() => void>();

export function openAccountDialog(dialog: AccountDialog | null) {
  current = dialog;
  for (const listener of listeners) listener();
}

export function useAccountDialog(): AccountDialog | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => null,
  );
}

/**
 * Makes an account current on a host and handles the tasks still on the previous one by the team setting: `keep` leaves
 * them, `restart` has the server move every movable one, `ask` moves the idle ones at once and asks about the rest.
 */
export function useSwitchAccount() {
  const { t } = useI18n();
  const calls = useAccountCalls();
  const settings = useAccountSwitchSettings();
  return (host: AccountHost, vendor: AccountVendor, accountId: string) => {
    const slot = host.accounts[vendor];
    if (slot === undefined || slot.activeAccountId === accountId) return;
    const labelOf = (id: string) => {
      const account = slot.accounts.find((row) => row.id === id);
      return account === undefined ? id : accountName(vendor, account, t);
    };
    const prev = slot.activeAccountId === null ? '' : labelOf(slot.activeAccountId);
    const next = labelOf(accountId);
    const vendorName = VENDOR_MARKS[vendor].name;
    calls.setActive(host.id, vendor, accountId).then(
      (response: SetActiveAccountResponse) => {
        const sessions = response.runningSessions;
        if (sessions.length === 0) {
          toastSuccess(
            t('{host} 的 {vendor} 已切换到 {next}', { host: host.name, vendor: vendorName, next }),
          );
          return;
        }
        const movable = sessions.filter((session) => session.movable);
        const stuck = sessions.filter((session) => !session.movable);
        const move = (rows: AccountRunningSession[]) =>
          rows.length === 0
            ? Promise.resolve()
            : calls
                .moveSessions(
                  host.id,
                  vendor,
                  rows.map((row) => row.sessionId),
                )
                .then(
                  () => undefined,
                  (error: unknown) => {
                    toastError(t('任务未能转到 {next}，仍用 {prev}', { next, prev }), error);
                    throw error;
                  },
                );
        const policy = settings.runningSessions;
        if (policy === 'keep' || (policy === 'restart' && movable.length === 0)) {
          toastSuccess(
            t('已切换到 {next}。运行中的 {n} 个任务仍用 {prev}，重启后才会切换', {
              next,
              n: sessions.length,
              prev,
            }),
          );
          return;
        }
        // Under `restart` the server has already moved the movable ones (s119 setMachineVendorActiveAccount).
        if (policy === 'restart') {
          toastSuccess(
            stuck.length === 0
              ? t('正在把 {n} 个任务转到 {next}', { n: movable.length, next })
              : t('正在把 {n} 个任务转到 {next}；{k} 个无法恢复对话，仍用 {prev}', {
                  n: movable.length,
                  next,
                  k: stuck.length,
                  prev,
                }),
          );
          return;
        }
        const idle = movable.filter((session) => !session.busy);
        const busy = movable.filter((session) => session.busy);
        void move(idle).then(
          () => {
            if (busy.length === 0 && stuck.length === 0) {
              toastSuccess(t('已切换到 {next}，{n} 个空闲任务已转过去', { next, n: idle.length }));
              return;
            }
            openAccountDialog({
              kind: 'switch-prompt',
              hostId: host.id,
              hostName: host.name,
              vendor,
              prev,
              next,
              idle: idle.length,
              busy,
              stuck,
            });
          },
          () => {},
        );
      },
      (error: unknown) =>
        toastError(
          prev === ''
            ? t('未能切换到 {next}', { next })
            : t('未能切换到 {next}，仍用 {prev}', { next, prev }),
          error,
        ),
    );
  };
}
