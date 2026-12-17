import { useEffect, useRef, useState } from 'react';
import { useServerVersion } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { formatServerVersion } from '../board/remote-update-toast.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { desktopHost, desktopMacosUnlock } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import {
  useCachedHostStatus,
  useCachedMacosUnlockStatus,
  writeCachedHostStatus,
  writeCachedMacosUnlockStatus,
} from './desktop-host-cache.js';
import { HostChangeDialog, hostOriginOf } from './host-change-dialog.js';

export function DesktopHostPanel() {
  const { t } = useI18n();
  const { live } = useLiveData();
  const active = useEmbeddedShellActive();
  const bridge = desktopHost();
  const unlockBridge = desktopMacosUnlock();
  const status = useCachedHostStatus(bridge);
  const unlockStatus = useCachedMacosUnlockStatus(unlockBridge);
  const [unlockEditing, setUnlockEditing] = useState(false);
  const [unlockUsername, setUnlockUsername] = useState(
    () => unlockStatus?.username ?? unlockStatus?.defaultUsername ?? '',
  );
  const unlockUsernameDirty = useRef(false);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [busy, setBusy] = useState(false);
  const [changing, setChanging] = useState(false);
  const serverVersion = useServerVersion(live, active);

  useEffect(() => {
    if (unlockStatus === null || unlockUsernameDirty.current) return;
    setUnlockUsername(unlockStatus.username ?? unlockStatus.defaultUsername ?? '');
  }, [unlockStatus]);

  const showHost = bridge !== null && status !== null;
  const showUnlock = unlockBridge !== null && unlockStatus?.supported === true;
  if (!showHost && !showUnlock) return null;

  const current = status?.connections.find((conn) => conn.id === status.activeId);
  const origin = current === undefined ? null : hostOriginOf(current.url);

  const toggleResident = async (checked: boolean) => {
    if (bridge === null || busy) return;
    setBusy(true);
    try {
      const next = await bridge.setResident(checked);
      if (next !== null) writeCachedHostStatus(bridge, next);
    } catch (error) {
      toastError(t('更新常驻主机设置失败，请重试。'), error);
    } finally {
      setBusy(false);
    }
  };

  const handleUnlockToggle = async (checked: boolean) => {
    if (unlockBridge === null || unlockBusy) return;
    if (checked) {
      unlockUsernameDirty.current = false;
      setUnlockUsername(unlockStatus?.username ?? unlockStatus?.defaultUsername ?? '');
      setUnlockPassword('');
      setUnlockEditing(true);
      return;
    }
    setUnlockBusy(true);
    try {
      const next = await unlockBridge.clear();
      unlockUsernameDirty.current = false;
      writeCachedMacosUnlockStatus(unlockBridge, next);
      setUnlockEditing(false);
      setUnlockPassword('');
      toastSuccess(t('已从本机 macOS Keychain 清除解锁凭据'));
    } catch (error) {
      toastError(t('清除本机 macOS Keychain 凭据失败，请重试。'), error);
    } finally {
      setUnlockBusy(false);
    }
  };

  const saveUnlockCredentials = async () => {
    if (unlockBridge === null || unlockBusy) return;
    if (unlockPassword.length === 0) {
      toastError(t('请输入本机登录密码'), null);
      return;
    }
    setUnlockBusy(true);
    try {
      const next = await unlockBridge.save({
        ...(unlockUsername.trim() !== '' ? { username: unlockUsername.trim() } : {}),
        password: unlockPassword,
      });
      unlockUsernameDirty.current = false;
      setUnlockPassword('');
      setUnlockEditing(false);
      writeCachedMacosUnlockStatus(unlockBridge, next);
      toastSuccess(t('已保存到本机 macOS Keychain'));
    } catch (error) {
      toastError(t('保存到本机 macOS Keychain 失败，请重试。'), error);
    } finally {
      setUnlockBusy(false);
    }
  };

  return (
    <SettingsPanel header={<h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('主机连接与常驻')}</h2>}>
      <div data-testid="desktop-host-panel" className="flex min-w-0 flex-col">
        {showHost && live && !serverVersion.isPending && (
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
        {showHost && status.residentSupported && (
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
        {showUnlock && unlockStatus !== null && (
          <div data-testid="desktop-macos-unlock-row" className="flex flex-col gap-2 px-4 py-3">
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-ui font-medium text-foreground">
                  {t('记住本机解锁密码（仅存于本机 macOS Keychain，绝不上传服务端）')}
                </span>
                <span className="text-ui text-content-secondary">
                  {unlockStatus.enabled
                    ? t(
                        '已保存在本机钥匙串（账号：{username}）。锁屏时将通过 Apple ARD 自动恢复桌面会话；冷启动 FileVault 仍需先在物理机完成首次登录。',
                        {
                          username: unlockStatus.username ?? '',
                        },
                      )
                    : t(
                        '可选开启：凭据仅写入本机 macOS Keychain，绝不落盘明文或上传服务端；冷启动 FileVault 需先在物理机完成首次登录。',
                      )}
                </span>
              </div>
              <ToggleSwitch
                checked={unlockStatus.enabled || unlockEditing}
                disabled={unlockBusy}
                aria-label={t('记住本机解锁密码（仅存于本机 macOS Keychain，绝不上传服务端）')}
                data-testid="desktop-macos-unlock-switch"
                onCheckedChange={(checked) => void handleUnlockToggle(checked)}
              />
            </div>
            {unlockEditing && (
              <div
                data-testid="desktop-macos-unlock-form"
                className="flex flex-col gap-2 rounded-(--radius-control) border border-border bg-group p-3"
              >
                <div className="flex flex-col gap-2 sm:flex-row">
                  <input
                    type="text"
                    autoComplete="off"
                    value={unlockUsername}
                    onChange={(e) => {
                      unlockUsernameDirty.current = true;
                      setUnlockUsername(e.target.value);
                    }}
                    placeholder={t('macOS 用户名')}
                    aria-label={t('macOS 用户名')}
                    data-testid="desktop-macos-unlock-username"
                    className="h-8 min-w-0 flex-1 rounded-(--radius-control) border border-border bg-background px-2.5 text-ui text-foreground outline-none"
                  />
                  <input
                    type="password"
                    autoComplete="off"
                    value={unlockPassword}
                    onChange={(e) => setUnlockPassword(e.target.value)}
                    placeholder={t('本机登录密码')}
                    aria-label={t('本机登录密码')}
                    data-testid="desktop-macos-unlock-password"
                    className="h-8 min-w-0 flex-1 rounded-(--radius-control) border border-border bg-background px-2.5 text-ui text-foreground outline-none"
                  />
                </div>
                <div className="flex items-center justify-end gap-2">
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={unlockBusy}
                    data-testid="desktop-macos-unlock-cancel"
                    onClick={() => {
                      setUnlockEditing(false);
                      setUnlockPassword('');
                    }}
                  >
                    {t('取消')}
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={unlockBusy || unlockPassword.length === 0}
                    data-testid="desktop-macos-unlock-save"
                    onClick={() => void saveUnlockCredentials()}
                  >
                    {t('保存到钥匙串')}
                  </Button>
                </div>
              </div>
            )}
          </div>
        )}
        {showHost && (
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
        )}
      </div>
      {showHost && status !== null && (
        <HostChangeDialog
          open={changing}
          status={status}
          bridge={bridge}
          onClose={() => setChanging(false)}
          onStatus={(next) => writeCachedHostStatus(bridge, next)}
        />
      )}
    </SettingsPanel>
  );
}
