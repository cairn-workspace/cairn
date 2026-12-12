import { type ReactNode, useEffect, useState } from 'react';
import { useApiMutations, useCapabilities } from '../api/hooks.js';
import { openAccountDialog } from '../components/accounts/account-actions.js';
import type { FoundProviderImport } from '../components/providers/found-providers.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { describeError } from '../lib/error-copy.js';
import type { CreateProviderDialog as CreateProviderDialogModule } from './create-provider-dialog.js';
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
}) {
  const { t } = useI18n();
  const added = () => toastSuccess(t('已添加服务商'));
  const mutations = useApiMutations(teamId);
  const capabilities = useCapabilities(live);
  const [CreateProviderDialog, setCreateProviderDialog] = useState<
    typeof CreateProviderDialogModule | null
  >(null);
  const pickerOpen = inline || view === 'picker' || view === 'codex-sign-in';
  const [picked, setPicked] = useState<DeviceSignInKind | null>(null);
  const signInKind: DeviceSignInKind | null = !live
    ? null
    : view === 'codex-sign-in'
      ? 'codex'
      : pickerOpen
        ? picked
        : null;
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

  useEffect(() => {
    let mounted = true;
    void import('./create-provider-dialog.js').then((module) => {
      if (mounted) setCreateProviderDialog(() => module.CreateProviderDialog);
    });
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <>
      {CreateProviderDialog !== null ? (
        <CreateProviderDialog
          open={pickerOpen}
          inline={inline}
          testId={testId}
          lead={lead}
          found={found}
          onClose={() => {
            onViewChange('closed');
            onConnectError(null);
            setPicked(null);
          }}
          onXaiSignIn={live ? () => setPicked('xai') : undefined}
          onCodexSignIn={live ? () => setPicked('codex') : undefined}
          onPickAccount={
            live
              ? (vendor) => {
                  onViewChange('closed');
                  openAccountDialog({ kind: 'login', vendor });
                }
              : undefined
          }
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
      ) : null}
    </>
  );
}
