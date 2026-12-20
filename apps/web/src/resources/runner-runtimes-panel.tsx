import {
  ACP_PUBLIC_REGISTRY_PRESETS,
  acpProviderId,
  isManagedCliRuntime,
  MANAGED_CLI_DESCRIPTORS,
  type MachineCapabilities,
  type ManagedInstallRuntime,
  OAR_MANAGED_HARNESSES,
  type OarRuntimeInventoryEntry,
} from '@cairn/shared';
import { ChevronDown, ChevronRight, Plus, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useLiveData } from '../api/provider.js';
import {
  useAddAcpAgent,
  useInstallManagedRuntime,
  useRemoveAcpAgent,
} from '../api/runner-runtimes.js';
import { SourceMark } from '../components/model-identity.js';
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsPanel } from '../components/settings-list.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import type { MachineRow } from '../types/records.js';

function installStatusLabel(entry: OarRuntimeInventoryEntry | undefined, t: TFunc): string {
  if (entry === undefined) return t('未探测');
  if (entry.installState === 'available') {
    return entry.version ? t('已安装 v{version}', { version: entry.version }) : t('已安装');
  }
  if (entry.installState === 'not_found') return t('未安装');
  if (entry.installState === 'installing') return t('安装中');
  if (entry.installState === 'unsupported') return t('不支持');
  return t('探测失败');
}

function authStatusLabel(entry: OarRuntimeInventoryEntry | undefined, t: TFunc): string {
  if (entry === undefined) return t('状态未知');
  if (entry.authState === 'logged_in') {
    return entry.accountLabel
      ? t('已登录（{account}）', { account: entry.accountLabel })
      : t('已登录');
  }
  if (entry.authState === 'logged_out') return t('未登录');
  if (entry.authState === 'unsupported') return t('无需登录');
  return t('登录未知');
}

interface ManagedRuntimeRow {
  readonly id: ManagedInstallRuntime;
  readonly label: string;
  readonly community?: boolean;
}

const MANAGED_RUNTIME_ROWS: readonly ManagedRuntimeRow[] = [
  ...OAR_MANAGED_HARNESSES.map((harness) => ({
    id: harness.id as ManagedInstallRuntime,
    label: harness.label,
    community: harness.community,
  })),
  ...MANAGED_CLI_DESCRIPTORS,
];

function ManagedRuntimeMark({ runtime }: { runtime: ManagedInstallRuntime }) {
  return isManagedCliRuntime(runtime) ? (
    <SourceMark provider={acpProviderId(runtime)} />
  ) : (
    <RuntimeBrandIcon runtime={runtime} size={16} />
  );
}

export function RunnerRuntimesPanel({ machine, online }: { machine: MachineRow; online: boolean }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const [showUninstalled, setShowUninstalled] = useState(false);
  const [customId, setCustomId] = useState('');
  const [customName, setCustomName] = useState('');
  const [customCommand, setCustomCommand] = useState('');
  const [customArgs, setCustomArgs] = useState('');

  const installMutation = useInstallManagedRuntime(teamId);
  const addAcpMutation = useAddAcpAgent(teamId);
  const removeAcpMutation = useRemoveAcpAgent(teamId);

  const machineId = machine.id ?? '';
  const capabilities = machine.capabilities as MachineCapabilities | null | undefined;
  const reported = capabilities?.runtimes ?? [];
  const byRuntime = new Map<string, OarRuntimeInventoryEntry>(
    reported.map((entry) => [entry.runtime, entry]),
  );
  const acpAgents = capabilities?.acp?.agents ?? [];
  const acpIds = new Set(acpAgents.map((agent) => agent.id));

  const installedHarnesses = MANAGED_RUNTIME_ROWS.filter(
    (descriptor) => byRuntime.get(descriptor.id)?.installState === 'available',
  );
  const uninstalledHarnesses = MANAGED_RUNTIME_ROWS.filter(
    (descriptor) => byRuntime.get(descriptor.id)?.installState !== 'available',
  );
  const primaryHarnesses =
    installedHarnesses.length > 0 ? installedHarnesses : [...MANAGED_RUNTIME_ROWS];

  const handleInstall = (runtime: ManagedInstallRuntime) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    installMutation.mutate(
      { runtime, machineId },
      {
        onSuccess: () => toastSuccess(t('已发送 {runtime} 安装与更新指令', { runtime })),
        onError: (err) => toastError(t('触发运行环境安装失败，请检查执行机连接后重试'), err),
      },
    );
  };

  const handleAddPreset = (preset: (typeof ACP_PUBLIC_REGISTRY_PRESETS)[number]) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    addAcpMutation.mutate(
      {
        machineId,
        agent: {
          id: preset.id,
          name: preset.name,
          command: preset.command,
          args: [...preset.args],
        },
      },
      {
        onSuccess: () => toastSuccess(t('已添加 ACP 代理 {name}', { name: preset.name })),
        onError: (err) => toastError(t('添加 ACP 代理失败，请重试'), err),
      },
    );
  };

  const handleAddCustom = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    const id = customId.trim();
    const name = customName.trim() || id;
    const command = customCommand.trim();
    if (!id || !command) return;
    const args = customArgs
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);
    addAcpMutation.mutate(
      {
        machineId,
        agent: {
          id,
          name,
          command,
          ...(args.length > 0 ? { args } : {}),
        },
      },
      {
        onSuccess: () => {
          setCustomId('');
          setCustomName('');
          setCustomCommand('');
          setCustomArgs('');
          toastSuccess(t('已添加 ACP 代理 {name}', { name }));
        },
        onError: (err) => toastError(t('添加 ACP 代理失败，请重试'), err),
      },
    );
  };

  const handleRemoveAcp = (agentId: string) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    removeAcpMutation.mutate(
      { machineId, agentId },
      {
        onSuccess: () => toastSuccess(t('已移除 ACP 代理 {id}', { id: agentId })),
        onError: (err) => toastError(t('移除 ACP 代理失败，请重试'), err),
      },
    );
  };

  const renderRuntimeRow = (descriptor: ManagedRuntimeRow) => {
    const entry = byRuntime.get(descriptor.id);
    const installable = entry?.installable ?? false;
    const isInstalled = entry?.installState === 'available';
    return (
      <div
        key={descriptor.id}
        data-testid={`runner-runtime-${descriptor.id}`}
        className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-ui"
      >
        <div className="flex min-w-0 items-center gap-2">
          <ManagedRuntimeMark runtime={descriptor.id} />
          <span className="truncate font-medium text-foreground">{descriptor.label}</span>
          {descriptor.community && (
            <Badge variant="outline" className="font-normal text-content-secondary">
              {t('社区')}
            </Badge>
          )}
        </div>
        <div className="flex flex-wrap items-center justify-end gap-x-2 gap-y-1 text-caption text-content-secondary">
          <span data-testid={`runner-runtime-install-${descriptor.id}`}>
            {installStatusLabel(entry, t)}
          </span>
          <span aria-hidden="true">·</span>
          <span data-testid={`runner-runtime-auth-${descriptor.id}`}>
            {authStatusLabel(entry, t)}
          </span>
          {installable && (
            <Button
              variant="secondary"
              size="sm"
              data-testid={`runner-runtime-action-${descriptor.id}`}
              disabled={!online || !machineId || installMutation.isPending}
              onClick={() => handleInstall(descriptor.id)}
            >
              {isInstalled ? t('更新') : t('安装')}
            </Button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div data-testid="machine-runtimes-panel" className="flex flex-col gap-4">
      <SettingsPanel
        header={
          <>
            <h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('运行环境')}</h2>
            <span className="text-caption tabular-nums text-content-secondary">
              {t('{installed}/{total} 已安装', {
                installed: installedHarnesses.length,
                total: MANAGED_RUNTIME_ROWS.length,
              })}
            </span>
          </>
        }
      >
        <div className="flex min-w-0 flex-col" data-testid="machine-runtimes-list">
          {primaryHarnesses.map(renderRuntimeRow)}
        </div>
        {installedHarnesses.length > 0 && uninstalledHarnesses.length > 0 && (
          <div className="flex min-w-0 flex-col px-2 pb-2">
            <button
              type="button"
              data-testid="machine-runtimes-more-toggle"
              aria-expanded={showUninstalled}
              onClick={() => setShowUninstalled((prev) => !prev)}
              className="flex min-h-9 w-full items-center justify-between gap-2 rounded-(--radius-control) px-2 py-1.5 text-left text-ui text-content-secondary hover:bg-(--menu-hover) pointer-coarse:min-h-11"
            >
              <span className="flex items-center gap-1.5">
                {showUninstalled ? (
                  <ChevronDown aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
                ) : (
                  <ChevronRight aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
                )}
                <span>
                  {showUninstalled
                    ? t('收起未安装运行环境')
                    : t('展开其余 {count} 个未安装运行环境', {
                        count: uninstalledHarnesses.length,
                      })}
                </span>
              </span>
            </button>
            {showUninstalled && (
              <div className="mt-1 flex min-w-0 flex-col rounded-(--radius-control) bg-background/50 dark:bg-(--surface-2)">
                {uninstalledHarnesses.map(renderRuntimeRow)}
              </div>
            )}
          </div>
        )}
      </SettingsPanel>

      <SettingsPanel
        header={
          <>
            <div className="flex items-center gap-2">
              <RuntimeBrandIcon runtime="acp" size={16} />
              <h2 className={SETTINGS_SECTION_TITLE_CLS}>{t('ACP 代理')}</h2>
            </div>
            <span className="text-caption tabular-nums text-content-secondary">
              {acpAgents.length > 0
                ? t('{count} 个已配置', { count: acpAgents.length })
                : t('暂无配置')}
            </span>
          </>
        }
      >
        <div
          className="flex min-w-0 flex-col gap-3 px-4 pt-1 pb-4"
          data-testid="machine-acp-section"
        >
          {acpAgents.length > 0 && (
            <div className="flex flex-col gap-1">
              {acpAgents.map((agent) => {
                const statusLabel =
                  agent.status === 'available'
                    ? agent.version
                      ? t('可用 · v{version}', { version: agent.version })
                      : t('可用')
                    : agent.authState === 'not_logged_in'
                      ? t('需要登录')
                      : agent.authState === 'keychain_locked'
                        ? t('需要解锁钥匙串')
                        : t('不可用');
                return (
                  <div
                    key={agent.id}
                    data-testid={`runner-acp-agent-${agent.id}`}
                    className="flex items-center justify-between gap-2 rounded-(--radius-control) px-2 py-1.5 text-ui"
                  >
                    <div className="flex min-w-0 items-center gap-1.5">
                      <SourceMark provider={acpProviderId(agent.id)} />
                      <span className="truncate font-medium text-foreground">{agent.name}</span>
                      {agent.source === 'auto' && <Badge variant="outline">{t('自动探测')}</Badge>}
                    </div>
                    <div className="flex items-center gap-2 text-caption text-content-secondary">
                      <span title={agent.status === 'unavailable' ? agent.error : undefined}>
                        {statusLabel}
                      </span>
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        aria-label={t('移除 ACP 代理 {name}', { name: agent.name })}
                        disabled={!online || !machineId || removeAcpMutation.isPending}
                        onClick={() => handleRemoveAcp(agent.id)}
                      >
                        <Trash2 aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex flex-wrap items-center gap-1.5" data-testid="runner-acp-presets">
            {ACP_PUBLIC_REGISTRY_PRESETS.filter((preset) => !acpIds.has(preset.id)).map(
              (preset) => (
                <Button
                  key={preset.id}
                  variant="secondary"
                  size="sm"
                  data-testid={`runner-acp-preset-${preset.id}`}
                  disabled={!online || !machineId || addAcpMutation.isPending}
                  onClick={() => handleAddPreset(preset)}
                >
                  <Plus aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
                  <SourceMark provider={acpProviderId(preset.id)} />
                  <span>{preset.name}</span>
                </Button>
              ),
            )}
          </div>

          <div
            className="grid grid-cols-1 gap-2 sm:grid-cols-4"
            data-testid="runner-acp-custom-form"
          >
            <input
              type="text"
              value={customId}
              onChange={(e) => setCustomId(e.target.value)}
              placeholder={t('代理标识')}
              aria-label={t('代理标识')}
              className="h-8 rounded-(--radius-control) bg-background px-2 text-ui text-foreground"
            />
            <input
              type="text"
              value={customName}
              onChange={(e) => setCustomName(e.target.value)}
              placeholder={t('显示名称')}
              aria-label={t('显示名称')}
              className="h-8 rounded-(--radius-control) bg-background px-2 text-ui text-foreground"
            />
            <input
              type="text"
              value={customCommand}
              onChange={(e) => setCustomCommand(e.target.value)}
              placeholder={t('启动命令')}
              aria-label={t('启动命令')}
              className="h-8 rounded-(--radius-control) bg-background px-2 text-ui text-foreground"
            />
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={customArgs}
                onChange={(e) => setCustomArgs(e.target.value)}
                placeholder={t('命令参数')}
                aria-label={t('命令参数')}
                className="h-8 min-w-0 flex-1 rounded-(--radius-control) bg-background px-2 text-ui text-foreground"
              />
              <Button
                variant="secondary"
                size="sm"
                data-testid="runner-acp-custom-add"
                disabled={
                  !online ||
                  !machineId ||
                  !customId.trim() ||
                  !customCommand.trim() ||
                  addAcpMutation.isPending
                }
                onClick={handleAddCustom}
              >
                {t('添加')}
              </Button>
            </div>
          </div>
        </div>
      </SettingsPanel>
    </div>
  );
}
