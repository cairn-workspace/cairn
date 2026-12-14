import type { ReactNode } from 'react';
import { useServerVersion } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { useDesktopUpdateControl } from '../board/desktop-update.js';
import { formatServerVersion } from '../board/remote-update-toast.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

export function ServerVersionLabel({
  pending,
  version,
  commit,
}: {
  pending: boolean;
  version: string | null;
  commit: string | null;
}) {
  const { t } = useI18n();
  const shortCommit = commit === null ? null : commit.slice(0, 7);
  const formatted = pending ? '\u00A0' : formatServerVersion(version, commit, t);
  let body: ReactNode = formatted;
  if (!pending) {
    if (version !== null) {
      body = <span className="font-mono">{formatted}</span>;
    } else if (shortCommit !== null && formatted.endsWith(shortCommit)) {
      body = (
        <>
          {formatted.slice(0, -shortCommit.length)}
          <span className="font-mono">{shortCommit}</span>
        </>
      );
    }
  }
  return (
    <span
      className="min-w-0 truncate text-caption text-content-secondary tabular-nums"
      data-testid="server-version"
      aria-busy={pending ? 'true' : 'false'}
    >
      {body}
    </span>
  );
}

export function SettingsVersionFooter() {
  const { t } = useI18n();
  const { live } = useLiveData();
  const serverVersion = useServerVersion(live);
  const desktopUpdate = useDesktopUpdateControl();
  const showDesktopUpdate = desktopUpdate.bridge !== null;
  const state = desktopUpdate.state;
  const downloading = state.status === 'downloading';
  const progress =
    downloading && Number.isFinite(state.percent)
      ? Math.round(Math.min(100, Math.max(0, state.percent)))
      : null;
  const phaseBusy = downloading || state.status === 'installing' || state.status === 'restarting';
  const updateLabel = downloading ? t('正在下载更新…') : desktopUpdate.view.label;

  if (!live && !showDesktopUpdate) return null;

  const desktopActionLabel =
    desktopUpdate.state.status === 'available' || desktopUpdate.state.status === 'ready'
      ? t('立即更新')
      : desktopUpdate.state.status === 'error' || desktopUpdate.state.status === 'offline'
        ? t('重试')
        : t('检查更新');

  return (
    <div data-testid="account-about" className="flex flex-col gap-1.5">
      {live && (
        <ServerVersionLabel
          pending={serverVersion.isPending}
          version={serverVersion.data?.version ?? null}
          commit={serverVersion.data?.commit ?? null}
        />
      )}
      {showDesktopUpdate && (
        <div
          data-testid="account-desktop-update-row"
          data-status={desktopUpdate.state.status}
          className="grid min-h-6 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-1.5"
        >
          <span
            className="min-w-0 flex-auto text-caption text-content-secondary tabular-nums"
            data-testid="account-desktop-update-status"
            role="status"
          >
            {updateLabel}
            {progress !== null && <span className="sr-only"> {progress}%</span>}
          </span>
          {progress !== null && (
            <span className="text-caption text-content-secondary tabular-nums" aria-hidden="true">
              {progress}%
            </span>
          )}
          {!phaseBusy && state.status !== 'unsupported' && (
            <Button
              variant="secondary"
              size="xs"
              className="flex-none pointer-coarse:min-h-11"
              data-testid="account-desktop-update-action"
              disabled={desktopUpdate.view.busy}
              title={
                desktopUpdate.state.status === 'error' ? desktopUpdate.state.message : undefined
              }
              onClick={() => void desktopUpdate.triggerUpdate()}
            >
              {desktopActionLabel}
            </Button>
          )}
          <div
            className="col-span-2 h-0.5 overflow-hidden rounded-full bg-(--running-track)"
            data-testid="account-desktop-update-progress"
            style={{ visibility: progress === null ? 'hidden' : 'visible' }}
            role="progressbar"
            aria-hidden={progress === null ? true : undefined}
            aria-label={progress === null ? undefined : t('正在下载更新…')}
            aria-valuenow={progress ?? undefined}
          >
            {progress !== null && (
              <div
                className="h-full origin-left rounded-full bg-running-bar"
                style={{ transform: `scaleX(${progress / 100})` }}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}
