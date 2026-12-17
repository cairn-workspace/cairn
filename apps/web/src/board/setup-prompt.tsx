import { PUBLISHED_PACKAGES } from '@cairn/shared';
import { Key, Laptop, Monitor } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useConnected } from '../api/connection-state.js';
import { useChief, useMachines, useProviders } from '../api/hooks.js';
import { useModelRouting } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import { machineDisplayName } from '../components/machine-display-name.js';
import type { NamedMachine } from '../components/machine-identity-context.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { localRunnerBridge, localRunnerCapabilityState } from '../desktop-shell.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { COORDINATOR_ROUTING_HREF } from '../resources/hrefs.js';
import { settingsHref } from '../settings/settings-href.js';
import { UpdateCairnButton } from './desktop-update.js';
import {
  coordinatorCanAnswer,
  type FirstRunStepId,
  type ModelSides,
  modelSides,
  modelSourceCount,
  resolveLiveSetupStep,
} from './first-run-checklist-model.js';

export interface SetupStep {
  next: FirstRunStepId;
  models: ModelSides;
}

export function useSetupStep(): SetupStep | null {
  const { live, teamId, instanceQuery } = useLiveData();
  const connected = useConnected();
  const providersQ = useProviders(teamId, live);
  const routingQ = useModelRouting(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const chiefQ = useChief(teamId, live);
  const anyError =
    instanceQuery?.isError === true ||
    providersQ.isError ||
    routingQ.isError ||
    machinesQ.isError ||
    chiefQ.isError;
  const models = modelSides(
    coordinatorCanAnswer(chiefQ.data),
    modelSourceCount(
      providersQ.data?.providers,
      routingQ.data === undefined ? undefined : (routingQ.data.connections ?? []),
    ),
  );
  return resolveLiveSetupStep({
    live,
    connected,
    anyError,
    models,
    machinesReady: machinesQ.data?.filter((machine) => machine.online || machine.starting === true)
      .length,
  });
}

export interface RunnerStep {
  title: string;
  why: string;
  command: string | null;
  reconnect: boolean;
  local: boolean;
  offline: boolean;
}

export function runnerStep(
  machines: readonly (NamedMachine & { online?: boolean; kind?: 'local' | 'remote' })[] | undefined,
  command: string,
  t: TFunc,
): RunnerStep {
  const offline = (machines ?? []).filter((machine) => machine.online === false);
  const [only] = offline;
  if (only === undefined) {
    return {
      title: t('连接一台执行机'),
      why: t('任务要在执行机上运行。添加一台电脑作为执行机后，等着的任务会自动开始。'),
      command: null,
      reconnect: false,
      local: false,
      offline: false,
    };
  }
  if (offline.length === 1 && only.kind === 'local') {
    return {
      title: t('{name} 离线', { name: machineDisplayName(only) }),
      why: t('Cairn 会在这台电脑唤醒后自动重连。'),
      command: null,
      reconnect: true,
      local: true,
      offline: true,
    };
  }
  if (offline.length === 1) {
    return {
      title: t('{name} 离线', { name: machineDisplayName(only) }),
      why: t('{name} 开机登录并联网后会自动重新上线。长时间未上线时，在它上面运行这条命令。', {
        name: machineDisplayName(only),
      }),
      command,
      reconnect: false,
      local: false,
      offline: true,
    };
  }
  return {
    title: t('{n} 台执行机都离线', { n: offline.length }),
    why: t('执行机开机登录并联网后会自动重新上线。长时间未上线时，在其中一台上运行这条命令。'),
    command,
    reconnect: false,
    local: false,
    offline: true,
  };
}

function ModelsNotice({ models }: { models: ModelSides }) {
  const { t } = useI18n();
  return (
    <ComposerNotice
      icon={Key}
      tone="waiting"
      testId="setup-prompt"
      titleTestId="setup-prompt-label"
      whyTestId="setup-prompt-hint"
      data-step="models"
      title={models.tasks ? t('Coordinator 还缺模型') : t('尚未接入模型来源')}
      why={
        models.tasks
          ? t('给 Coordinator 选一个可用的模型后，它就能回复你。')
          : t('接入一个模型来源（订阅、API key 或本地模型）后，Coordinator 就能回复你。')
      }
      actions={
        <Button
          size="sm"
          data-testid="setup-prompt-action"
          className={COMPOSER_NOTICE_ACTION_CLS}
          render={<Link to={models.tasks ? COORDINATOR_ROUTING_HREF : settingsHref('routing')} />}
        >
          {models.tasks ? t('选 Coordinator 模型') : t('接入模型来源')}
        </Button>
      }
    />
  );
}

function ModelsPrompt({ models, empty }: { models: ModelSides; empty: boolean }) {
  const { t } = useI18n();
  const href = settingsHref('routing');
  if (empty) {
    return (
      <div
        data-testid="setup-prompt"
        data-step="models"
        data-variant="empty"
        className="mx-auto mb-10 flex w-[calc(100%-2rem)] max-w-chat flex-1 flex-col items-center justify-center gap-4 text-center"
      >
        <p
          data-testid="setup-prompt-label"
          className="m-0 voice-title text-title text-balance text-foreground"
        >
          {models.tasks
            ? t('Coordinator 还缺模型')
            : t('先接入一个模型来源，Coordinator 才能回复你')}
        </p>
        <Button
          variant="primary"
          data-testid="setup-prompt-action"
          size="lg"
          className="h-11 gap-2 rounded-(--radius-control) px-5 text-title"
          render={<Link to={models.tasks ? COORDINATOR_ROUTING_HREF : href} />}
        >
          <Key className="size-5" />
          {models.tasks ? t('选 Coordinator 模型') : t('接入模型来源')}
        </Button>
      </div>
    );
  }
  return <ModelsNotice models={models} />;
}

function MachinePrompt() {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const machinesQ = useMachines(teamId, live);
  const [runnerCapability] = useState(localRunnerCapabilityState);
  const [bridge] = useState(localRunnerBridge);
  const [reconnecting, setReconnecting] = useState(false);
  const step = runnerStep(machinesQ.data, `${PUBLISHED_PACKAGES.cli.command} start`, t);
  return (
    <ComposerNotice
      icon={step.local ? Laptop : Monitor}
      tone={step.offline ? 'waiting' : 'neutral'}
      testId="setup-prompt"
      titleTestId="setup-prompt-label"
      whyTestId="setup-prompt-hint"
      data-step="machine"
      title={step.title}
      why={step.why}
      command={step.command}
      actions={
        step.reconnect ? (
          runnerCapability === 'allowed' && bridge !== null ? (
            <Button
              variant="secondary"
              size="sm"
              data-testid="setup-prompt-reconnect"
              className={COMPOSER_NOTICE_ACTION_CLS}
              disabled={reconnecting}
              onClick={() => {
                setReconnecting(true);
                void bridge
                  .reconnect()
                  .catch((error) => toastError(t('未能重新连接，请重试。'), error))
                  .finally(() => setReconnecting(false));
              }}
            >
              {reconnecting && <RingSpinner className="size-3.5" />}
              {t(reconnecting ? '正在重新连接…' : '重新连接')}
            </Button>
          ) : runnerCapability === 'needs-update' ? (
            <UpdateCairnButton
              testId="setup-prompt-update-cairn"
              className={COMPOSER_NOTICE_ACTION_CLS}
            />
          ) : null
        ) : (
          <Button
            variant="secondary"
            size="sm"
            data-testid="setup-prompt-action"
            className={COMPOSER_NOTICE_ACTION_CLS}
            render={<Link to={settingsHref('machines')} />}
          >
            {step.offline ? t('查看执行机') : t('添加执行机')}
          </Button>
        )
      }
    />
  );
}

export function SetupPrompt({ step, empty }: { step: SetupStep; empty: boolean }) {
  return step.next === 'models' ? (
    <ModelsPrompt models={step.models} empty={empty} />
  ) : (
    <MachinePrompt />
  );
}
