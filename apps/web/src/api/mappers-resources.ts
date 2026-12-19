import {
  type McpServerRecord,
  MODEL_SOURCE_RUNTIME_LABELS,
  type ModelSource,
  type ModelSourceRuntime,
  type SkillRecord,
  type ScheduleRecord as WireSchedule,
} from '@cairn/shared';
import { relativeTime } from '../board/rel-time.js';
import { DOUBAO_PROVIDER } from '../components/model-select-core.js';
import type {
  ScheduleRecord as DisplaySchedule,
  MachineRow,
  McpRow,
  ModelOption,
  SkillRow,
} from '../fixtures/records.js';
import type { MachineProvider } from './claude-accounts.js';
import type { MachineView } from './machine-view.js';

export function mapSchedules(rows: WireSchedule[]): DisplaySchedule[] {
  return rows.map((r) => ({
    id: r.id,
    teamId: r.teamId,
    projectId: r.projectId,
    todoId: r.todoId,
    chiefThreadId: r.chiefThreadId ?? null,
    kind: r.kind,
    cron: r.cron,
    prompt: r.prompt,
    at: r.at,
    tz: r.tz,
    nextRunAt: r.nextRunAt ?? 0,
    lastRunAt: r.lastRunAt,
    lastRunStatus: r.lastRunStatus,
    lastRunError: r.lastRunError,
    triggerSpec: r.triggerSpec as WireSchedule['triggerSpec'],
    webhookMasked: r.webhookMasked,
    webhookLastUsedAt: r.webhookLastUsedAt,
    missedRunWindowMs: r.missedRunWindowMs,
    createdAt: r.createdAt,
    createdBy: r.createdBy,
    enabled: r.enabled,
    pausedReason: r.pausedReason,
    precheckCommand: r.precheckCommand,
    precheckTimeoutMs: r.precheckTimeoutMs,
    consecutiveFailures: r.consecutiveFailures,
    retryCount: r.retryCount,
    lastTriggerKey: r.lastTriggerKey,
    lastPrecheckAt: r.lastPrecheckAt,
    lastPrecheckExitCode: r.lastPrecheckExitCode,
    lastPrecheckError: r.lastPrecheckError,
    todo: r.todo,
    thread: r.thread ?? null,
  }));
}

export function mapMachines(
  rows: (MachineView & { providers?: MachineProvider[] })[],
): MachineRow[] {
  const local = rows.filter((m) => m.kind === 'local');
  const attached = rows.filter((m) => m.kind !== 'local');
  return [...local, ...attached].map((m) => {
    const cliVersion = m.latestCliVersion ?? m.capabilities?.runnerReleaseVersion;
    return {
      id: m.id,
      kind: m.kind,
      displayName: m.displayName,
      registeredName: m.registeredName,
      ...(m.hostname !== undefined ? { hostname: m.hostname } : {}),
      online: m.online,
      ...(m.lastSeenAt !== undefined ? { lastSeenAt: m.lastSeenAt } : {}),
      ...(cliVersion != null && cliVersion !== '' ? { cliVersion } : {}),
      enabledRuntimes: m.enabledRuntimes,
      ...(m.acceptsAutoDispatch !== undefined
        ? { acceptsAutoDispatch: m.acceptsAutoDispatch }
        : {}),
      ...(m.runningSteps !== undefined ? { runningSteps: m.runningSteps } : {}),
      ...(m.capabilities !== undefined ? { capabilities: m.capabilities } : {}),
      ...(m.harnessDrift !== undefined ? { harnessDrift: m.harnessDrift } : {}),
      ...(m.claudeLogin !== undefined ? { claudeLogin: m.claudeLogin } : {}),
      ...(m.syncHealth !== undefined ? { syncHealth: m.syncHealth } : {}),
      ...(m.providers !== undefined ? { providers: m.providers } : {}),
    };
  });
}

export function mapSkills(rows: SkillRecord[]): SkillRow[] {
  return rows.map((s) => ({
    name: s.name,
    description: s.description ?? '',
    ...(s.enabled !== undefined ? { enabled: s.enabled } : {}),
    ...(s.origin !== undefined ? { origin: s.origin } : {}),
    ...(s.sourceHarness !== undefined ? { sourceHarness: s.sourceHarness } : {}),
    ...(s.computerName !== undefined ? { computerName: s.computerName } : {}),
    ...(s.source !== undefined ? { source: s.source } : {}),
    ...(s.lifecycle !== undefined ? { lifecycle: s.lifecycle } : {}),
  }));
}

export function mapMcpServers(rows: McpServerRecord[], now: number): McpRow[] {
  return rows.map((m) => ({
    name: m.label,
    kind: m.transport === 'http' ? 'HTTP' : 'stdio',
    url: m.transport === 'http' ? m.url : m.slug,
    ago: relativeTime(m.createdAt, now),
  }));
}

export const RUNTIME_LABELS: Record<ModelSourceRuntime, string> = MODEL_SOURCE_RUNTIME_LABELS;

function thinkingOf(
  m: ModelSource['models'][number],
): Pick<
  ModelOption,
  'thinkingLevels' | 'thinkingDefault' | 'coordinatorThinkingLevels' | 'coordinatorThinkingDefault'
> {
  const inServer = m.inServerThinkingLevels !== undefined;
  const coordinatorLevels = inServer ? m.inServerThinkingLevels : m.thinkingLevels;
  const coordinatorDefault = inServer ? m.inServerThinkingDefault : m.thinkingDefault;
  return {
    ...(m.thinkingLevels !== undefined ? { thinkingLevels: m.thinkingLevels } : {}),
    ...(m.thinkingDefault !== undefined ? { thinkingDefault: m.thinkingDefault } : {}),
    ...(coordinatorLevels !== undefined ? { coordinatorThinkingLevels: coordinatorLevels } : {}),
    ...(coordinatorDefault !== undefined ? { coordinatorThinkingDefault: coordinatorDefault } : {}),
  };
}

export function toModelOptions(all: ModelSource[]): ModelOption[] {
  const sources = all.filter((source) => source.runnable !== false);
  const keyOf = (source: ModelSource, id: string) => {
    const provider = source.provider ?? source.runtime;
    return source.runtime === 'claude-code' && source.machineId !== undefined
      ? `${provider}/${source.machineId}/${id}`
      : `${provider}/${id}`;
  };
  const livenessByKey = new Map<string, 'alive' | 'dead' | 'unknown'>();
  for (const source of sources) {
    for (const m of source.models) {
      if (m.id === '') continue;
      const lv = m.liveness ?? 'unknown';
      const key = keyOf(source, m.id);
      const prev = livenessByKey.get(key);
      if (prev === undefined || (lv === 'dead' && prev !== 'dead')) {
        livenessByKey.set(key, lv);
      }
    }
  }
  const options: ModelOption[] = [];
  const positions = new Map<string, number>();
  for (const source of sources) {
    const provider = source.provider ?? source.runtime;
    const providerLabel =
      source.providerLabel ||
      (source.runtime === 'pi'
        ? provider !== 'pi'
          ? provider
          : ''
        : (RUNTIME_LABELS[source.runtime] ?? source.runtime));
    for (const m of source.models) {
      if (m.id === '') continue;
      const key = keyOf(source, m.id);
      const position = positions.get(key) ?? options.length;
      const prior = options[position];
      if (
        prior &&
        (provider !== DOUBAO_PROVIDER || prior.thinkingLevels?.length || !m.thinkingLevels?.length)
      )
        continue;
      positions.set(key, position);
      const lv = livenessByKey.get(key);
      options[position] = {
        runtime: source.runtime,
        provider,
        providerLabel,
        modelId: m.id,
        modelName: m.name,
        ...(source.machineId !== undefined ? { machineId: source.machineId } : {}),
        ...(lv !== undefined && lv !== 'unknown' ? { liveness: lv } : {}),
        ...(m.updateRequired !== undefined ? { updateRequired: m.updateRequired } : {}),
        ...thinkingOf(m),
      };
    }
  }
  return options;
}
