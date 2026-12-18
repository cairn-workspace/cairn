import type { AccountVendor } from '@cairn/shared';
import { type AccountHost, useAccountHosts } from '../../api/runner-accounts.js';
import { useI18n } from '../../i18n/provider.js';
import {
  PICKER_GROUP_CLS,
  PICKER_GROUP_HEAD_CLS,
  PICKER_ROW_CLS,
  PICKER_TILE_CLS,
} from '../../resources/create-provider-dialog.js';
import { useSwitchAccount } from '../accounts/account-actions.js';
import { accountLabel, SUBSCRIPTION_VENDORS, VENDOR_MARKS } from '../accounts/account-vendors.js';
import { Button } from '../ui/button.js';

export interface DetectedSubscription {
  key: string;
  vendor: AccountVendor;
  name: string;
  host: AccountHost;
  account: { id: string; label: string; identity?: string };
  active: boolean;
}

/**
 * Subscriptions already signed in on this team's runners, reported by the daemon through machine
 * capabilities. Unlike the desktop-file bridge this works on the web build and on every desktop
 * shell, so an existing Antigravity login is visible the moment the Add account picker opens.
 */
export function useDetectedSubscriptions(): DetectedSubscription[] {
  const { hosts, query } = useAccountHosts();
  if (query.isPending || query.isError) return [];
  const rows: DetectedSubscription[] = [];
  for (const host of hosts) {
    if (!host.online) continue;
    for (const vendor of SUBSCRIPTION_VENDORS) {
      const slot = host.accounts[vendor];
      if (slot === undefined) continue;
      for (const account of slot.accounts) {
        if (account.state !== 'signed-in' && account.state !== 'limited') continue;
        rows.push({
          key: `${host.id}:${vendor}:${account.id}`,
          vendor,
          name: VENDOR_MARKS[vendor].name,
          host,
          account: {
            id: account.id,
            label: account.label,
            ...(account.identity !== undefined ? { identity: account.identity } : {}),
          },
          active: slot.activeAccountId === account.id,
        });
      }
    }
  }
  return rows;
}

export function DetectedSubscriptionsGroup({
  rows,
  onUsed,
}: {
  rows: readonly DetectedSubscription[];
  onUsed?: () => void;
}) {
  const { t } = useI18n();
  const switchAccount = useSwitchAccount();
  if (rows.length === 0) return null;
  return (
    <fieldset data-testid="detected-subscriptions" className={PICKER_GROUP_CLS}>
      <legend className={PICKER_GROUP_HEAD_CLS}>{t('已检测到的订阅')}</legend>
      {rows.map((row) => {
        const { Mark } = VENDOR_MARKS[row.vendor];
        return (
          <Button
            key={row.key}
            variant="ghost"
            data-testid={`detected-subscription-${row.vendor}-${row.account.id}`}
            className={PICKER_ROW_CLS}
            onClick={() => {
              if (!row.active) switchAccount(row.host, row.vendor, row.account.id);
              onUsed?.();
            }}
          >
            <span aria-hidden className={PICKER_TILE_CLS}>
              <Mark width={16} height={16} />
            </span>
            <span className="min-w-0 truncate">{row.name}</span>
            <span className="min-w-0 truncate text-content-secondary">
              {accountLabel(row.account)}
            </span>
            <span className="min-w-0 truncate text-content-secondary">{row.host.name}</span>
            <span className="ml-auto flex-none text-ui text-content-secondary">
              {row.active ? t('当前') : t('设为当前')}
            </span>
          </Button>
        );
      })}
    </fieldset>
  );
}
