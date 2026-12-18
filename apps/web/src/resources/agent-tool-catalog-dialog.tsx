import type { AcpAgentSpec, AcpPublicRegistryPreset, ManagedUpdateRuntime } from '@cairn/shared';
import { useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { useAddAcpAgent, useInstallManagedRuntime } from '../api/runner-runtimes.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import { RuntimeBrandIcon } from '../components/runtime-brand-icon.js';
import { SETTINGS_SECTION_TITLE_CLS, SettingsCard } from '../components/settings-list.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { SearchField, SearchInput } from '../components/ui/search-field.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import type { MachineRow } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { agentToolCatalog, isMachineOnline } from './machine-alignment.js';
import { ResourceRow, RowLine, RowMeta, RowText, RowTitle } from './parts.js';

function matches(query: string, ...fields: string[]): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return fields.some((field) => field.toLowerCase().includes(needle));
}

export function AgentToolCatalogDialog({
  open,
  onClose,
  machines,
  scope,
}: {
  open: boolean;
  onClose: () => void;
  machines: readonly MachineRow[];
  scope: MachineRow | null;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const installMutation = useInstallManagedRuntime(teamId);
  const addAcpMutation = useAddAcpAgent(teamId);
  const [query, setQuery] = useState('');
  const [custom, setCustom] = useState({ id: '', name: '', command: '', args: '' });
  const catalog = agentToolCatalog(machines, scope);
  const targets = (scope === null ? machines : [scope]).filter(
    (machine) => isMachineOnline(machine) && machine.id != null,
  );
  const targetIds = targets.map((machine) => machine.id as string);
  const pending = installMutation.isPending || addAcpMutation.isPending;
  const harnesses = catalog.harnesses.filter((descriptor) =>
    matches(query, descriptor.label, descriptor.id),
  );
  const presets = catalog.acpPresets.filter((preset) =>
    matches(query, preset.name, preset.id, preset.description),
  );

  const close = () => {
    setQuery('');
    onClose();
  };

  const installHarness = (runtime: ManagedUpdateRuntime, label: string) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    installMutation.mutate(
      { runtime, ...(scope?.id != null ? { machineId: scope.id } : {}) },
      {
        onSuccess: () => toastSuccess(t('已开始安装 {name}', { name: label })),
        onError: (err) => toastError(t('触发运行环境安装失败，请检查执行机连接后重试'), err),
      },
    );
  };

  const addAcp = async (agent: AcpAgentSpec) => {
    if (!live) {
      blockDemoWrite();
      return false;
    }
    try {
      await Promise.all(
        targetIds.map((machineId) => addAcpMutation.mutateAsync({ machineId, agent })),
      );
      toastSuccess(t('已添加 ACP 代理 {name}', { name: agent.name }));
      return true;
    } catch (err) {
      toastError(t('添加 ACP 代理失败，请重试'), err);
      return false;
    }
  };

  const addPreset = (preset: AcpPublicRegistryPreset) =>
    void addAcp({
      id: preset.id,
      name: preset.name,
      command: preset.command,
      args: [...preset.args],
    });

  const customReady = custom.id.trim() !== '' && custom.command.trim() !== '';
  const addCustom = async () => {
    if (!customReady) return;
    const args = custom.args
      .trim()
      .split(/\s+/)
      .filter((part) => part.length > 0);
    const added = await addAcp({
      id: custom.id.trim(),
      name: custom.name.trim() || custom.id.trim(),
      command: custom.command.trim(),
      ...(args.length > 0 ? { args } : {}),
    });
    if (added) setCustom({ id: '', name: '', command: '', args: '' });
  };

  const noTarget = targetIds.length === 0;
  const subtitle = noTarget
    ? t('暂无在线执行机')
    : scope === null
      ? t('安装到 {n} 台在线执行机', { n: targetIds.length })
      : t('安装到 {name}', { name: scope.displayName });

  return (
    <DialogShell
      title={t('添加工具')}
      subtitle={subtitle}
      open={open}
      busy={pending}
      onClose={close}
      size="m"
    >
      <div data-testid="agent-tool-catalog" className="flex min-w-0 flex-col gap-4">
        <SearchField>
          <SearchInput
            aria-label={t('筛选工具')}
            placeholder={t('筛选工具')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </SearchField>
        {harnesses.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className={SETTINGS_SECTION_TITLE_CLS}>{t('Agent 工具')}</h3>
            <SettingsCard>
              {harnesses.map((descriptor) => (
                <ResourceRow
                  key={descriptor.id}
                  data-testid={`agent-tool-catalog-${descriptor.id}`}
                  className="min-h-11"
                >
                  <RuntimeBrandIcon runtime={descriptor.id} size={16} />
                  <RowText>
                    <RowLine>
                      <RowTitle>{descriptor.label}</RowTitle>
                      {descriptor.community === true && <RowMeta>{t('社区')}</RowMeta>}
                    </RowLine>
                  </RowText>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`agent-tool-add-${descriptor.id}`}
                    disabled={noTarget || pending}
                    onClick={() =>
                      installHarness(descriptor.id as ManagedUpdateRuntime, descriptor.label)
                    }
                  >
                    {t('添加')}
                  </Button>
                </ResourceRow>
              ))}
            </SettingsCard>
          </section>
        )}
        {presets.length > 0 && (
          <section className="flex flex-col gap-2">
            <h3 className={SETTINGS_SECTION_TITLE_CLS}>{t('ACP 代理')}</h3>
            <SettingsCard>
              {presets.map((preset) => (
                <ResourceRow
                  key={preset.id}
                  data-testid={`agent-tool-catalog-${preset.id}`}
                  className="min-h-11"
                >
                  <RuntimeBrandIcon runtime="acp" size={16} />
                  <RowText>
                    <RowTitle>{preset.name}</RowTitle>
                  </RowText>
                  <Button
                    variant="secondary"
                    size="sm"
                    data-testid={`agent-tool-add-${preset.id}`}
                    disabled={noTarget || pending}
                    onClick={() => addPreset(preset)}
                  >
                    {t('添加')}
                  </Button>
                </ResourceRow>
              ))}
            </SettingsCard>
          </section>
        )}
        {harnesses.length === 0 && presets.length === 0 && (
          <p className="m-0 py-4 text-center text-ui text-content-secondary">
            {query.trim() === '' ? t('可添加的工具均已添加') : t('没有匹配的工具')}
          </p>
        )}
        {scope !== null && !noTarget && (
          <section className="flex flex-col gap-2" data-testid="runner-acp-custom-form">
            <h3 className={SETTINGS_SECTION_TITLE_CLS}>{t('自定义 ACP 代理')}</h3>
            <FormStack className="max-w-none">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <FormField label={t('代理标识')} htmlFor="acp-custom-id">
                  <Input
                    id="acp-custom-id"
                    className={FORM_CONTROL_CLS}
                    autoComplete="off"
                    spellCheck={false}
                    value={custom.id}
                    onChange={(event) => setCustom((c) => ({ ...c, id: event.target.value }))}
                  />
                </FormField>
                <FormField label={t('显示名称')} htmlFor="acp-custom-name">
                  <Input
                    id="acp-custom-name"
                    className={FORM_CONTROL_CLS}
                    autoComplete="off"
                    value={custom.name}
                    onChange={(event) => setCustom((c) => ({ ...c, name: event.target.value }))}
                  />
                </FormField>
                <FormField label={t('启动命令')} htmlFor="acp-custom-command">
                  <Input
                    id="acp-custom-command"
                    className={FORM_CONTROL_CLS}
                    autoComplete="off"
                    spellCheck={false}
                    value={custom.command}
                    onChange={(event) => setCustom((c) => ({ ...c, command: event.target.value }))}
                  />
                </FormField>
                <FormField label={t('命令参数')} htmlFor="acp-custom-args">
                  <Input
                    id="acp-custom-args"
                    className={FORM_CONTROL_CLS}
                    autoComplete="off"
                    spellCheck={false}
                    value={custom.args}
                    onChange={(event) => setCustom((c) => ({ ...c, args: event.target.value }))}
                  />
                </FormField>
              </div>
              <div className="flex justify-end">
                <Button
                  variant="secondary"
                  size="sm"
                  data-testid="runner-acp-custom-add"
                  disabled={!customReady || pending}
                  onClick={() => void addCustom()}
                >
                  {t('添加')}
                </Button>
              </div>
            </FormStack>
          </section>
        )}
      </div>
    </DialogShell>
  );
}
