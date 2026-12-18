import { type DesktopNextStep, desktopPermissionStateSchema } from '@cairn/shared';
import { useEffect, useId, useState } from 'react';
import { ApiError } from '../api/api-error.js';
import { useDesktopSetup } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { CommandLine } from '../components/chat/composer-notice.js';
import { NoticeDetailToggle, RawError } from '../components/chat/notice-line.js';
import { Disclosure } from '../components/disclosure.js';
import { EmptyState } from '../components/empty-state.js';
import {
  type MacPermissionId,
  MacPermissionOpenButton,
  MacPermissionRows,
  type MacPermissionStates,
} from '../components/mac-permission-rows.js';
import { MachineIcon } from '../components/machine-label.js';
import { SettingsFlat, SettingsRow } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastSuccess } from '../components/ui/toaster.js';
import type { MachineRow, RunnerDesktop } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';

// A runner whose desktop is not ready says why, and the frame fixes it where it can (ian 12-11): a Mac missing a grant
// opens that grant's System Settings pane on that Mac, a Linux runner installs its desktop from one click or names the
// command to run there. Every runner is treated alike; the state comes only from its `capabilities.desktop`.
export type DesktopSetupState = NonNullable<RunnerDesktop['reason']>;

const SETUP_STATES: ReadonlySet<string> = new Set<DesktopSetupState>([
  'needs-permission',
  'not-installed',
  'installing',
  'install-failed',
  'unsupported-platform',
  'no-display',
  'screen-sharing-off',
]);

export const isDesktopSetupState = (value: string): value is DesktopSetupState =>
  SETUP_STATES.has(value);

// A reason this web does not know (a newer or older runner) is no setup state: the frame shows the desktop path.
export function desktopSetupState(desktop: RunnerDesktop | undefined): DesktopSetupState | null {
  if (desktop === undefined || desktop.ready) return null;
  const reason = desktop.reason;
  return reason !== undefined && isDesktopSetupState(reason) ? reason : null;
}

// A grant the runner could not read stays `unknown`, never missing. The shared schema also reads an older runner's
// booleans.
function grantStates(permissions: RunnerDesktop['permissions']): MacPermissionStates {
  const stateOf = (value: unknown) => {
    const parsed = desktopPermissionStateSchema.safeParse(value);
    return parsed.success ? parsed.data : 'unknown';
  };
  return {
    screenRecording: stateOf(permissions?.screenRecording),
    accessibility: stateOf(permissions?.accessibility),
  };
}

const ROW_CLS = 'min-h-10 py-1';

const NEXT_GRANT: Partial<Record<DesktopNextStep, MacPermissionId>> = {
  'grant-accessibility': 'accessibility',
  'grant-screen-recording': 'screenRecording',
};

// The runner reports its grants within 5 s of opening the driver (s142 contract); past this the press is free again.
const START_DRIVER_REPORT_MS = 8000;

type StartDriverRefusal = 'offline' | 'not-installed' | 'not-mac' | 'other';
type StartDriverPress = 'waiting' | StartDriverRefusal;

// The route refuses with 409 and one of three reasons (s142); any other refusal is one plain line too (C5).
function startDriverRefusal(error: unknown): StartDriverRefusal | null {
  if (!(error instanceof ApiError) || error.status !== 409) return null;
  if (/offline/i.test(error.message)) return 'offline';
  if (/not installed/i.test(error.message)) return 'not-installed';
  if (/macOS/.test(error.message)) return 'not-mac';
  return 'other';
}

function useStartDriver(machineId: string | undefined, nextStep: DesktopNextStep | null) {
  const { teamId } = useLiveData();
  const { startDriver } = useDesktopSetup(teamId);
  const report = `${machineId ?? ''}:${nextStep ?? ''}`;
  const [seen, setSeen] = useState(report);
  const [press, setPress] = useState<StartDriverPress | null>(null);
  if (seen !== report) {
    setSeen(report);
    setPress(null);
  }
  useEffect(() => {
    if (press !== 'waiting') return;
    const timer = window.setTimeout(() => setPress(null), START_DRIVER_REPORT_MS);
    return () => window.clearTimeout(timer);
  }, [press]);
  const start = () => {
    if (machineId === undefined) return;
    setPress(null);
    startDriver.mutate(machineId, {
      onSuccess: () => setPress('waiting'),
      onError: (error) => {
        const refusal = startDriverRefusal(error);
        if (refusal === null) return;
        markErrorSurfaced(error);
        setPress(refusal);
      },
    });
  };
  return {
    busy: startDriver.isPending || press === 'waiting',
    refusal: press === null || press === 'waiting' ? null : press,
    start,
  };
}

function macDesktopHelperName(rawAppName: string | undefined, fallback: string): string {
  const trimmed = rawAppName?.trim();
  if (trimmed === undefined || trimmed === '' || /^cua[\s-]*driver$/i.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

function MacGrants({
  machineId,
  name,
  desktop,
}: {
  machineId: string | undefined;
  name: string;
  desktop: RunnerDesktop;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const setup = useDesktopSetup(teamId);
  const app = macDesktopHelperName(desktop.grantTarget?.appName, t('Cairn 桌面助手'));
  const version = desktop.grantTarget?.version;
  const appWithVersion = version === undefined ? app : `${app} ${version}`;
  const nextStep = desktop.nextStep ?? null;
  const nextGrant = nextStep === null ? undefined : NEXT_GRANT[nextStep];
  const upgradeCommand =
    nextStep === 'upgrade' && desktop.install?.auto !== true ? desktop.install?.command : undefined;
  const driver = useStartDriver(machineId, nextStep);
  const open = (permission: MacPermissionId) => {
    if (machineId === undefined) return;
    setup.openPermissionSettings.mutate(
      { machineId, permission },
      { onSuccess: () => toastSuccess(t('已在 {name} 上打开系统设置', { name })) },
    );
  };
  const nextLine = (() => {
    if (nextStep === 'start-driver') {
      switch (driver.refusal) {
        case 'offline':
          return t('{name} 离线', { name });
        case 'not-installed':
          return t('{name} 尚未安装 {app}', { name, app });
        case 'not-mac':
          return t('只有 Mac 支持此桌面服务');
        case 'other':
          return t('未能在 {name} 上启动 {app}', { name, app });
        case null:
          return t('正在 {name} 上启动 {app}', { name, app });
      }
    }
    if (nextStep !== 'upgrade') return undefined;
    return upgradeCommand === undefined
      ? t('{app} 需要升级', { app: appWithVersion })
      : t('{app} 需要升级，在 {name} 的终端里运行这条命令', { app: appWithVersion, name });
  })();
  const heading =
    nextStep === 'start-driver'
      ? t('正在连接 {app}', { app })
      : t('在 系统设置 › 隐私与安全性 里允许 {app}', { app });
  return (
    <>
      <h2 className="m-0 text-ui font-medium text-balance break-keep text-foreground">{heading}</h2>
      {/* Rows sit on the frame itself (no card inside the frame, V4), compact so the next step fits the 16:10 box. */}
      <div className="w-full max-w-sm text-left">
        <SettingsFlat>
          <MacPermissionRows
            states={grantStates(desktop.permissions)}
            rowClassName={ROW_CLS}
            action={(id, state) =>
              state !== 'denied' || machineId === undefined ? null : (
                <MacPermissionOpenButton
                  id={id}
                  primary={id === nextGrant}
                  disabled={setup.openPermissionSettings.isPending}
                  onClick={() => open(id)}
                />
              )
            }
          >
            {nextLine !== undefined && (
              <SettingsRow
                label={nextLine}
                labelTestId="desktop-next-step"
                labelClassName="text-balance"
                className={ROW_CLS}
              >
                {nextStep === 'start-driver' && machineId !== undefined && (
                  <Button
                    variant="primary"
                    size="sm"
                    data-testid="desktop-start-driver"
                    className="pointer-coarse:h-11"
                    disabled={driver.busy}
                    onClick={driver.start}
                  >
                    {driver.busy && <RingSpinner aria-hidden data-icon="inline-start" />}
                    {t('重新检查')}
                  </Button>
                )}
                {nextStep === 'upgrade' &&
                  desktop.install?.auto === true &&
                  machineId !== undefined && (
                    <Button
                      variant="primary"
                      size="sm"
                      data-testid="desktop-upgrade"
                      className="pointer-coarse:h-11"
                      disabled={setup.install.isPending}
                      onClick={() => setup.install.mutate(machineId)}
                    >
                      {t('升级 {app}', { app })}
                    </Button>
                  )}
              </SettingsRow>
            )}
          </MacPermissionRows>
        </SettingsFlat>
      </div>
      {upgradeCommand !== undefined && (
        <CommandLine
          command={upgradeCommand}
          testId="desktop-install-command"
          copyTestId="desktop-install-copy"
          className="w-full max-w-sm"
        />
      )}
    </>
  );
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
        return <MacGrants machineId={machineId} name={name} desktop={desktop} />;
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
      case 'screen-sharing-off':
        return (
          <EmptyState
            className="p-0"
            media={media}
            title={t('需要开启屏幕共享')}
            description={t('在 {name} 的「系统设置 › 通用 › 共享」里开启「屏幕共享」', { name })}
          />
        );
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
      {(state === 'install-failed' || state === 'screen-sharing-off') &&
        desktop.detail !== undefined && (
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
