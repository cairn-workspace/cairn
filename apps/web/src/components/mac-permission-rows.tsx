import type { HostPermissions } from '@cairn/shared';
import { Info } from 'lucide-react';
import { useI18n } from '../i18n/provider.js';
import { IconTooltip } from './icon-tooltip.js';
import { SettingsCard, SettingsRow } from './settings-list.js';
import { Button } from './ui/button.js';

export type MacPermissionId = 'screenRecording' | 'accessibility';

export const MAC_PERMISSION_IDS: readonly MacPermissionId[] = ['screenRecording', 'accessibility'];

const SETTLED = new Set(['granted', 'not_required']);

export function macPermissionGranted(
  permissions: HostPermissions | null | undefined,
  id: MacPermissionId,
): boolean {
  return permissions != null && SETTLED.has(permissions[id]);
}

export function macPermissionsComplete(permissions: HostPermissions | null | undefined): boolean {
  return MAC_PERMISSION_IDS.every((id) => macPermissionGranted(permissions, id));
}

export function MacPermissionRows({
  permissions,
  onOpen,
  openDisabled = false,
}: {
  permissions: HostPermissions | null | undefined;
  onOpen?: (() => void) | undefined;
  openDisabled?: boolean;
}) {
  const { t } = useI18n();
  const copy: Record<MacPermissionId, { label: string; what: string }> = {
    screenRecording: {
      label: t('屏幕录制'),
      what: t('让 Coordinator 看到这台 Mac 的屏幕，而不只是读应用里的文字'),
    },
    accessibility: {
      label: t('辅助功能'),
      what: t('让 Coordinator 读取并操作应用：点击、输入、切换窗口'),
    },
  };
  return (
    <SettingsCard>
      {MAC_PERMISSION_IDS.map((id) => {
        const granted = macPermissionGranted(permissions, id);
        return (
          <SettingsRow
            key={id}
            testId={`mac-permission-${id}`}
            dataStatus={granted ? 'granted' : 'missing'}
            label={copy[id].label}
          >
            <IconTooltip
              side="bottom"
              label={copy[id].what}
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid={`mac-permission-info-${id}`}
                  className="text-content-secondary hover:bg-transparent dark:hover:bg-transparent"
                />
              }
            >
              <Info aria-hidden strokeWidth={1.75} className="size-4" />
            </IconTooltip>
            <span role="status" className="text-ui text-content-secondary whitespace-nowrap">
              {granted ? t('已授权') : t('未授权')}
            </span>
            {!granted && (onOpen !== undefined || openDisabled) && (
              <Button
                variant="secondary"
                size="sm"
                data-testid={`mac-permission-open-${id}`}
                disabled={onOpen === undefined}
                className="pointer-coarse:h-11"
                onClick={onOpen}
              >
                {t('打开系统设置')}
              </Button>
            )}
          </SettingsRow>
        );
      })}
    </SettingsCard>
  );
}
