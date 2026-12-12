import { useEffect, useState } from 'react';
import { useServerVersion } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { formatServerVersion } from '../board/remote-update-toast.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import { type DesktopHostStatus, desktopHost } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { HostChangeDialog, hostOriginOf } from './host-change-dialog.js';

export function DesktopHostPanel() {
  const { t } = useI18n();
  const { live } = useLiveData();
  const bridge = desktopHost();
  const [status, setStatus] = useState<DesktopHostStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const serverVersion = useServerVersion(live);

  useEffect(() => {
    if (bridge === null) return;
    let active = true;
    void bridge
      .status()
      .then((next) => {
        if (active && next !== null) setStatus(next);
      })
      .catch(() => {
        if (active) setStatus(null);
      });
    return () => {
      active = false;
    };
  }, [bridge]);

  if (bridge === null || status === null) return null;

  const current = status.connections.find((conn) => conn.id === status.activeId);
  const origin = current === undefined ? null : hostOriginOf(current.url);

  const toggleResident = async (checked: boolean) => {
    if (busy) return;
    setBusy(true);
    try {
      const next = await bridge.setResident(checked);
      if (next !== null) setStatus(next);
    } catch (error) {
      toastError(t('更新常驻主机设置失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsPanel header={<h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('主机连接与常驻')}</h2>}>
      <div data-testid="desktop-host-panel" className="flex min-w-0 flex-col">
        {live && !serverVersion.isPending && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <span className="text-ui font-medium text-foreground">{t('当前主机版本')}</span>
            <span
              className="text-ui text-content-secondary tabular-nums"
              data-testid="host-server-version"
            >
              {formatServerVersion(
                serverVersion.data?.version ?? null,
                serverVersion.data?.commit ?? null,
                t,
              )}
            </span>
          </div>
        )}
        {status.residentSupported && (
          <div className="flex items-center justify-between gap-3 px-4 py-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="text-ui font-medium text-foreground">{t('本机常驻主机')}</span>
              <span className="text-ui text-content-secondary">
                {t('退出应用后保持服务在线，随应用自动更新')}
              </span>
            </div>
            <ToggleSwitch
              checked={status.residentInstalled}
              disabled={busy}
              aria-label={t('本机常驻主机')}
              data-testid="desktop-resident-switch"
              onCheckedChange={(checked) => void toggleResident(checked)}
            />
          </div>
        )}
        <div
          data-testid="desktop-host-current"
          className="flex items-center justify-between gap-3 px-4 py-2.5"
        >
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span className="truncate text-ui font-medium text-foreground">
              {current === undefined || current.kind === 'local' ? t('本机') : current.name}
            </span>
            {origin !== null && (
              <span
                data-testid="desktop-host-origin"
                className="truncate text-ui text-content-secondary"
              >
                {origin}
              </span>
            )}
          </div>
          <Button
            size="sm"
            variant="secondary"
            data-testid="desktop-host-change"
            className="flex-none pointer-coarse:h-11"
            onClick={() => setChanging(true)}
          >
            {t('更换主机')}
          </Button>
        </div>
      </div>
      <HostChangeDialog
        open={changing}
        status={status}
        bridge={bridge}
        onClose={() => setChanging(false)}
        onStatus={setStatus}
      />
    </SettingsPanel>
  );
}
