import { useEffect, useRef, useState } from 'react';
import { InfoTip } from '../components/info-tip.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { ToggleSwitch } from '../components/toggle-switch.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { desktopMacosUnlock } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import {
  loadCachedMacosUnlockStatus,
  useCachedMacosUnlockStatus,
  writeCachedMacosUnlockStatus,
} from './desktop-host-cache.js';

export function LocalKeychainPanel({ className }: { className?: string }) {
  const { t } = useI18n();
  const active = useEmbeddedShellActive();
  const unlockBridge = desktopMacosUnlock();
  const unlockStatus = useCachedMacosUnlockStatus(unlockBridge);
  const [unlockEditing, setUnlockEditing] = useState(false);
  const [unlockUsername, setUnlockUsername] = useState(
    () => unlockStatus?.username ?? unlockStatus?.defaultUsername ?? '',
  );
  const unlockUsernameDirty = useRef(false);
  const [unlockPassword, setUnlockPassword] = useState('');
  const [unlockBusy, setUnlockBusy] = useState(false);

  useEffect(() => {
    if (!active || unlockBridge === null) return;
    void loadCachedMacosUnlockStatus(unlockBridge, true);
  }, [active, unlockBridge]);

  useEffect(() => {
    if (unlockStatus === null || unlockUsernameDirty.current) return;
    setUnlockUsername(unlockStatus.username ?? unlockStatus.defaultUsername ?? '');
  }, [unlockStatus]);

  if (unlockBridge === null || unlockStatus?.supported !== true) return null;

  const handleUnlockToggle = async (checked: boolean) => {
    if (unlockBusy) return;
    if (checked) {
      unlockUsernameDirty.current = false;
      setUnlockUsername(unlockStatus.username ?? unlockStatus.defaultUsername ?? '');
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
      toastSuccess(t('已从本机钥匙串清除解锁凭据'));
    } catch (error) {
      toastError(t('清除本机钥匙串凭据失败，请重试。'), error);
    } finally {
      setUnlockBusy(false);
    }
  };

  const saveUnlockCredentials = async () => {
    if (unlockBusy) return;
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
      toastSuccess(t('已保存到本机钥匙串'));
    } catch (error) {
      toastError(t('保存到本机钥匙串失败，请重试。'), error);
    } finally {
      setUnlockBusy(false);
    }
  };

  return (
    <SettingsPanel
      {...(className !== undefined ? { className } : {})}
      header={
        <>
          <h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('本机钥匙串')}</h2>
          <Badge
            variant="outline"
            data-testid="local-keychain-scope-badge"
            className="font-normal text-content-secondary"
          >
            {t('仅存当前 Mac · 不上传服务端')}
          </Badge>
        </>
      }
    >
      <div data-testid="local-keychain-panel" className="flex min-w-0 flex-col">
        <div data-testid="desktop-macos-unlock-row" className="flex flex-col gap-3 px-4 py-3">
          <div className="flex items-center justify-between gap-3">
            <div className="flex min-w-0 flex-col gap-0.5">
              <span className="flex items-center gap-1 text-ui font-medium text-foreground">
                <span>{t('锁屏自动解锁')}</span>
                <InfoTip
                  info={t(
                    '凭据仅写入当前 Mac 的系统钥匙串，绝不落盘明文或上传服务端。仅用于登录后锁屏时自动恢复桌面会话；冷启动或 FileVault 界面仍需先在物理机首次登录。',
                  )}
                />
              </span>
              <span className="text-ui text-content-secondary">
                {unlockStatus.enabled
                  ? t(
                      '已为账号 {username} 开启，锁屏时可自动恢复桌面会话；冷启动 FileVault 仍需先在物理机完成首次登录。',
                      { username: unlockStatus.username ?? '' },
                    )
                  : t(
                      '未开启。开启后可在锁屏时自动恢复桌面会话；冷启动 FileVault 仍需先在物理机完成首次登录。',
                    )}
              </span>
            </div>
            <ToggleSwitch
              checked={unlockStatus.enabled || unlockEditing}
              disabled={unlockBusy}
              aria-label={t('锁屏自动解锁')}
              data-testid="desktop-macos-unlock-switch"
              onCheckedChange={(checked) => void handleUnlockToggle(checked)}
            />
          </div>
          {unlockEditing && (
            <div
              data-testid="desktop-macos-unlock-form"
              className="flex flex-col gap-2 rounded-(--radius-control) border border-border bg-background/60 p-3 dark:bg-(--surface-2)"
            >
              <div className="flex flex-col gap-2 sm:flex-row">
                <Input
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
                  className="min-w-0 flex-1"
                />
                <Input
                  type="password"
                  autoComplete="off"
                  value={unlockPassword}
                  onChange={(e) => setUnlockPassword(e.target.value)}
                  placeholder={t('本机登录密码')}
                  aria-label={t('本机登录密码')}
                  data-testid="desktop-macos-unlock-password"
                  className="min-w-0 flex-1"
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
      </div>
    </SettingsPanel>
  );
}
