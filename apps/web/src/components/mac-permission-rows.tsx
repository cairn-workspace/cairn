import type { HostPermissions } from '@cairn/shared';
import { Check } from 'lucide-react';
import type { ReactNode } from 'react';
import { useI18n } from '../i18n/provider.js';
import { SettingsCard, SettingsRow } from './settings-list.js';
import { Button } from './ui/button.js';

export type MacPermissionId = 'screenRecording' | 'accessibility';

export const MAC_PERMISSION_IDS: readonly MacPermissionId[] = ['screenRecording', 'accessibility'];

// What a Mac reports for one grant. `unknown` is a grant that could not be read, never a missing one.
export type MacPermissionState = 'granted' | 'denied' | 'unknown';
export type MacPermissionStates = Record<MacPermissionId, MacPermissionState>;

export function hostPermissionStates(
  permissions: HostPermissions | null | undefined,
): MacPermissionStates {
  const stateOf = (id: MacPermissionId): MacPermissionState => {
    const state = permissions?.[id];
    if (state === 'granted' || state === 'not_required') return 'granted';
    return state === 'denied' ? 'denied' : 'unknown';
  };
  return { screenRecording: stateOf('screenRecording'), accessibility: stateOf('accessibility') };
}

export function macPermissionsComplete(permissions: HostPermissions | null | undefined): boolean {
  const states = hostPermissionStates(permissions);
  return MAC_PERMISSION_IDS.every((id) => states[id] === 'granted');
}

// One row per grant with its own state (Orca's Computer Use pane does the same); the caller puts the row's action
// (the button that opens that grant's pane) after the state, and may add rows of its own after the grants.
export function MacPermissionRows({
  states,
  action,
  rowClassName,
  children,
}: {
  states: MacPermissionStates;
  action?: (id: MacPermissionId, state: MacPermissionState) => ReactNode;
  rowClassName?: string;
  children?: ReactNode;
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
  const stateLabel: Record<MacPermissionState, string> = {
    granted: t('已允许'),
    denied: t('未允许'),
    unknown: t('无法读取'),
  };
  return (
    <SettingsCard>
      {MAC_PERMISSION_IDS.map((id) => {
        const state = states[id];
        return (
          <SettingsRow
            key={id}
            testId={`mac-permission-${id}`}
            dataStatus={state === 'denied' ? 'missing' : state}
            label={copy[id].label}
            info={copy[id].what}
            labelClassName="whitespace-nowrap"
            className={rowClassName}
          >
            <span
              role="status"
              className="flex items-center gap-1 text-ui text-content-secondary whitespace-nowrap"
            >
              {state === 'granted' && <Check aria-hidden strokeWidth={1.75} className="size-4" />}
              {stateLabel[state]}
            </span>
            {action?.(id, state)}
          </SettingsRow>
        );
      })}
      {children}
    </SettingsCard>
  );
}

// A row's action: opens that grant's own System Settings pane.
export function MacPermissionOpenButton({
  id,
  primary = false,
  disabled = false,
  onClick,
}: {
  id: MacPermissionId;
  primary?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <Button
      variant={primary ? 'primary' : 'secondary'}
      size="sm"
      data-testid={`mac-permission-open-${id}`}
      disabled={disabled}
      className="pointer-coarse:h-11"
      onClick={onClick}
    >
      {t('打开系统设置')}
    </Button>
  );
}
