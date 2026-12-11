import { useId, useState } from 'react';
import { useDesktopSetup } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { CommandLine } from '../components/chat/composer-notice.js';
import { NoticeDetailToggle, RawError } from '../components/chat/notice-line.js';
import { Disclosure } from '../components/disclosure.js';
import { EmptyState } from '../components/empty-state.js';
import { MachineIcon } from '../components/machine-label.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastSuccess } from '../components/ui/toaster.js';
import type { MachineRow, RunnerDesktop } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

// A runner whose desktop is not ready says why, and the frame fixes it where it can (ian 12-11): a Mac missing a grant
// opens the matching System Settings pane on that Mac, a Linux runner installs its desktop from one click or names the
// command to run there. Every runner is treated alike; the state comes only from its `capabilities.desktop`.
export type DesktopSetupState = NonNullable<RunnerDesktop['reason']>;

const SETUP_STATES: ReadonlySet<string> = new Set<DesktopSetupState>([
  'needs-permission',
  'not-installed',
  'installing',
  'install-failed',
  'unsupported-platform',
  'no-display',
]);

export const isDesktopSetupState = (value: string): value is DesktopSetupState =>
  SETUP_STATES.has(value);

// A reason this web does not know (a newer or older runner) is no setup state: the frame shows the desktop path.
export function desktopSetupState(desktop: RunnerDesktop | undefined): DesktopSetupState | null {
  if (desktop === undefined || desktop.ready) return null;
  const reason = desktop.reason;
  return reason !== undefined && isDesktopSetupState(reason) ? reason : null;
}

function missingGrantsTitle(
  permissions: RunnerDesktop['permissions'],
  t: (key: string) => string,
): string {
  const accessibility = permissions?.accessibility === false;
  const screenRecording = permissions?.screenRecording === false;
  if (accessibility && screenRecording) return t('需要允许辅助功能和屏幕录制');
  if (accessibility) return t('需要允许辅助功能');
  if (screenRecording) return t('需要允许屏幕录制');
  return t('需要授权');
}

export function DesktopSetup({
  state,
  machine,
  name,
  desktop,
}: {
  state: DesktopSetupState;
  machine: MachineRow;
  name: string;
  desktop: RunnerDesktop;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const setup = useDesktopSetup(teamId);
  const [detailOpen, setDetailOpen] = useState(false);
  const detailId = useId();
  const machineId = machine.id;
  const install = () => {
    if (machineId !== undefined) setup.install.mutate(machineId);
  };
  const command = desktop.install?.auto === true ? undefined : desktop.install?.command;
  const showsCommand =
    command !== undefined && (state === 'not-installed' || state === 'install-failed');
  // The OS mark gives way to a command or an open 详情, so they fit the 16:10 frame.
  const media =
    showsCommand || detailOpen ? undefined : <MachineIcon machine={machine} className="size-8" />;
  const installAction =
    machineId === undefined || desktop.install?.auto !== true
      ? undefined
      : {
          label: state === 'install-failed' ? t('重试') : t('安装桌面'),
          testId: 'desktop-install',
          disabled: setup.install.isPending,
          onClick: install,
        };

  if (state === 'installing') {
    return (
      <span
        data-testid="computer-desktop-setup"
        className="flex items-center gap-2 text-ui text-content-secondary"
      >
        <RingSpinner aria-hidden="true" className="size-4" />
        {t('正在安装桌面')}
      </span>
    );
  }

  const body = (() => {
    switch (state) {
      case 'needs-permission':
        return (
          <EmptyState
            className="p-0"
            media={media}
            title={missingGrantsTitle(desktop.permissions, t)}
            description={t('系统设置会在 {name} 上打开', { name })}
            action={
              machineId === undefined
                ? undefined
                : {
                    label: t('打开系统设置'),
                    testId: 'desktop-permission-open',
                    disabled: setup.openPermissionSettings.isPending,
                    onClick: () =>
                      setup.openPermissionSettings.mutate(machineId, {
                        onSuccess: () => toastSuccess(t('已在 {name} 上打开系统设置', { name })),
                      }),
                  }
            }
          />
        );
      case 'not-installed':
        return (
          <EmptyState
            className="p-0"
            media={media}
            title={t('桌面尚未安装')}
            description={
              command === undefined ? undefined : t('在 {name} 的终端里运行这条命令', { name })
            }
            action={installAction}
          />
        );
      // One plain line from the reason code (C5); what the runner said stays behind 详情.
      case 'install-failed':
        return (
          <EmptyState
            className="p-0"
            media={media}
            title={t('桌面未能安装')}
            description={
              command === undefined ? undefined : t('在 {name} 的终端里运行这条命令', { name })
            }
            action={installAction}
          />
        );
      case 'unsupported-platform':
        return (
          <EmptyState className="p-0" media={media} title={t('这台执行机的系统不支持显示桌面')} />
        );
      case 'no-display':
        return <EmptyState className="p-0" media={media} title={t('这台执行机没有图形界面')} />;
    }
  })();

  // The command, the way out, comes before 详情.
  return (
    <div
      data-testid="computer-desktop-setup"
      className="my-auto flex w-full flex-col items-center gap-2"
    >
      {body}
      {showsCommand && (
        <CommandLine
          command={command}
          testId="desktop-install-command"
          copyTestId="desktop-install-copy"
          className="w-full max-w-sm"
        />
      )}
      {state === 'install-failed' && desktop.detail !== undefined && (
        <div className="flex w-full max-w-sm flex-col items-center">
          <NoticeDetailToggle
            open={detailOpen}
            controls={detailId}
            onToggle={() => setDetailOpen((open) => !open)}
          />
          <Disclosure open={detailOpen} className="w-full">
            <RawError id={detailId} text={desktop.detail} testId="desktop-install-detail" />
          </Disclosure>
        </div>
      )}
    </div>
  );
}
