import type { AccountVendor } from '@cairn/shared';
import { type ReactNode, useState } from 'react';
import { useApiMutations, useCapabilities } from '../api/hooks.js';
import { useAccountCalls, useAccountHosts, useLookForHostLogins } from '../api/runner-accounts.js';
import { openAccountDialog } from '../components/accounts/account-actions.js';
import {
  addableVendors,
  SUBSCRIPTION_VENDORS,
  signedInRows,
  VENDOR_MARKS,
  vendorHosts,
  vendorSignInStatus,
} from '../components/accounts/account-vendors.js';
import type { FoundProviderImport } from '../components/providers/found-providers.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { describeError } from '../lib/error-copy.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import { CreateProviderDialog, type DetectedSubscription } from './create-provider-dialog.js';
import { type DeviceSignInKind, useDeviceSignIn } from './device-sign-in.js';

export type AddProviderView = 'closed' | 'picker' | 'codex-sign-in';

export function AddProviderFlow({
  teamId,
  live,
  view,
  onViewChange,
  connectError,
  onConnectError,
  inline = false,
  testId,
  lead,
  found,
  showSignedIn = false,
  onAccountVendor,
}: {
  teamId: string | undefined;
  live: boolean;
  view: AddProviderView;
  onViewChange: (view: AddProviderView) => void;
  connectError: string | null;
  onConnectError: (message: string | null) => void;
  inline?: boolean;
  testId?: string;
  lead?: ReactNode;
  found?: FoundProviderImport;
  showSignedIn?: boolean;
  onAccountVendor?: (vendor: AccountVendor) => void;
}) {
  const { t } = useI18n();
  const added = () => toastSuccess(t('已添加服务商'));
  const accountHosts = useAccountHosts();
  const accountCalls = useAccountCalls();
  useLookForHostLogins();
  const [importing, setImporting] = useState(false);
  const detectedRows: DetectedSubscription[] = accountHosts.hosts.flatMap((host) =>
    SUBSCRIPTION_VENDORS.flatMap((vendor) => {
      const detected = host.accounts[vendor]?.detected;
      if (detected === undefined) return [];
      return [
        {
          key: `${host.id}:${vendor}`,
          host,
          vendor,
          ...(detected.identity === undefined ? {} : { identity: detected.identity }),
          ...(host.online ? {} : { blocked: t('离线，暂时不能导入') }),
        },
      ];
    }),
  );
  const importDetected = async (rows: readonly DetectedSubscription[]) => {
    setImporting(true);
    const failed: string[] = [];
    for (const row of rows) {
      await accountCalls.importLogin(row.host.id, row.vendor).catch((error: unknown) => {
        failed.push(VENDOR_MARKS[row.vendor].name);
        toastError(
          t('{vendor} 没有导入，请重试。', { vendor: VENDOR_MARKS[row.vendor].name }),
          error,
        );
      });
    }
    setImporting(false);
    const done = rows.length - failed.length;
    if (done > 0) toastSuccess(t('已导入 {n} 个订阅', { n: done }));
  };
  const accountStatus = (vendor: AccountVendor) => {
    const rows = vendorHosts(accountHosts.hosts, vendor);
    return signedInRows(rows).length === 0 ? '' : vendorSignInStatus(rows, t);
  };
  const mutations = useApiMutations(teamId);
  const active = useEmbeddedShellActive();
  const capabilities = useCapabilities(live);
  const pickerOpen = inline || (active && (view === 'picker' || view === 'codex-sign-in'));
  const [picked, setPicked] = useState<DeviceSignInKind | null>(null);
  const signInKind: DeviceSignInKind | null =
    !live || !active ? null : view === 'codex-sign-in' ? 'codex' : pickerOpen ? picked : null;
  const signIn = useDeviceSignIn({
    kind: signInKind,
    start: { codex: mutations.startCodexDevice, xai: mutations.startXaiDevice },
    poll: { codex: mutations.pollCodexDevice, xai: mutations.pollXaiDevice },
    onComplete: (created) => {
      if (created) added();
      else toastSuccess(t('已连接服务商'));
      setPicked(null);
      onViewChange('closed');
    },
    onCancel: () => {
      setPicked(null);
      if (view === 'codex-sign-in') onViewChange('closed');
    },
  });

  return (
    <CreateProviderDialog
      open={pickerOpen}
      inline={inline}
      testId={testId}
      lead={lead}
      found={found}
      showSignedIn={showSignedIn}
      accounts={{
        vendors: addableVendors(accountHosts.hosts),
        status: accountStatus,
        detected: {
          rows: detectedRows,
          hosts: accountHosts.hosts,
          importing,
          importRows: importDetected,
        },
        onPick: (vendor) => {
          onViewChange('closed');
          onAccountVendor?.(vendor);
          openAccountDialog({ kind: 'login', vendor });
        },
      }}
      onClose={() => {
        onViewChange('closed');
        onConnectError(null);
        setPicked(null);
      }}
      onXaiSignIn={live ? () => setPicked('xai') : undefined}
      onCodexSignIn={live ? () => setPicked('codex') : undefined}
      signIn={signIn}
      pending={mutations.createProvider.isPending}
      probeModels={live ? (body) => mutations.probeProviderModels.mutateAsync(body) : undefined}
      onCreate={
        live
          ? (body) =>
              mutations.createProvider.mutate(body, {
                onSuccess: () => {
                  added();
                  onViewChange('closed');
                },
                onError: (error) => toastError(t('添加服务商失败，请重试。'), error),
              })
          : undefined
      }
      onConnect={
        live
          ? (presetId) => {
              onConnectError(null);
              mutations.startProviderOAuth.mutate(presetId, {
                onSuccess: (data) => window.location.assign(data.authorizationUrl),
                onError: (err) =>
                  onConnectError(
                    describeError(err, t, { serverText: false }) ?? t('无法发起登录，请重试。'),
                  ),
              });
            }
          : undefined
      }
      oauthSignIn={live ? capabilities.data?.githubOAuth === true : true}
      connectPending={mutations.startProviderOAuth.isPending}
      connectError={connectError}
    />
  );
}
