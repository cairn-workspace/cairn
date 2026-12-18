import {
  ACP_PUBLIC_REGISTRY_PRESETS,
  type MachineCapabilities,
  type ManagedUpdateRuntime,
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
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { Button } from '../components/ui/button.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';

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

export function RunnerRuntimesPanel({ machine, online }: { machine: MachineRow; online: boolean }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const [expanded, setExpanded] = useState(false);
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

  const installedCount = reported.filter((entry) => entry.installState === 'available').length;

  const handleInstall = (runtime: ManagedUpdateRuntime) => {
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

  return (
    <div data-testid="machine-runtimes-panel" className="px-3 pb-2">
      <button
        type="button"
        data-testid="machine-runtimes-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
        className="flex min-h-8 w-full items-center justify-between gap-2 rounded-(--radius-control) px-2 py-1 text-left text-ui text-content-secondary hover:bg-(--menu-hover) max-sm:min-h-11 pointer-coarse:min-h-11"
      >
        <span className="flex items-center gap-1.5">
          {expanded ? (
            <ChevronDown aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
          ) : (
            <ChevronRight aria-hidden="true" width={16} height={16} strokeWidth={1.75} />
          )}
          <span>{t('运行环境与 ACP 代理')}</span>
        </span>
        <span className="tabular-nums text-caption text-content-secondary">
          {t('{installed}/{total} 已安装 · {acp} ACP', {
            installed: installedCount,
            total: OAR_MANAGED_HARNESSES.length,
            acp: acpAgents.length,
          })}
        </span>
      </button>

      {expanded && (
        <div className="mt-2 flex flex-col gap-3 rounded-(--radius-control) bg-group p-3">
          <div className="flex flex-col gap-1" data-testid="machine-runtimes-list">
            {OAR_MANAGED_HARNESSES.map((descriptor) => {
              const entry = byRuntime.get(descriptor.id);
              const installable = entry?.installable ?? false;
              const isInstalled = entry?.installState === 'available';
              return (
                <div
                  key={descriptor.id}
                  data-testid={`runner-runtime-${descriptor.id}`}
                  className="flex min-w-0 items-center justify-between gap-2 rounded-(--radius-control) px-2 py-1 text-ui"
                >
                  <div className="flex min-w-0 items-center gap-2">
                    <RuntimeBrandIcon runtime={descriptor.id} size={16} />
                    <span className="truncate font-medium text-foreground">{descriptor.label}</span>
                    {descriptor.community && (
                      <span className="text-caption text-content-secondary">{t('社区')}</span>
                    )}
                  </div>
                  <div className="flex flex-none items-center gap-2 text-caption text-content-secondary">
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
                        onClick={() => handleInstall(descriptor.id as ManagedUpdateRuntime)}
                      >
                        {isInstalled ? t('更新') : t('安装')}
                      </Button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>

          <div className="flex flex-col gap-2" data-testid="machine-acp-section">
            <div className="flex items-center gap-2 text-ui font-medium text-foreground">
              <RuntimeBrandIcon runtime="acp" size={16} />
              <span>{t('ACP 代理')}</span>
            </div>

            {acpAgents.length > 0 && (
              <div className="flex flex-col gap-1">
                {acpAgents.map((agent) => (
                  <div
                    key={agent.id}
                    data-testid={`runner-acp-agent-${agent.id}`}
                    className="flex items-center justify-between gap-2 rounded-(--radius-control) px-2 py-1 text-ui"
                  >
                    <span className="truncate text-foreground">{agent.name}</span>
                    <div className="flex items-center gap-2 text-caption text-content-secondary">
                      <span>{agent.status === 'available' ? t('可用') : t('不可用')}</span>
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
                ))}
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
        </div>
      )}
    </div>
  );
}
