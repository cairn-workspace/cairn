import type { TopModel } from '@cairn/shared';
import { ChevronRight, Clock } from 'lucide-react';
import { Link } from 'react-router';
import { useModelCatalog } from '../api/conversation-model.js';
import { chosenRef } from '../chief/model-pane-data.js';
import { COMPOSER_NOTICE_ACTION_CLS, ComposerNotice } from '../components/chat/composer-notice.js';
import { type BrowserNav, ModelBrowser } from '../components/model-browser.js';
import { type BrowserCatalog, staleRowState } from '../components/model-browser-data.js';
import { ModelPickerPopup } from '../components/model-picker-popup.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import type { ModelOption, TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { isEndPhase, isInFlightPhase } from '../phase.js';
import { FREQUENT_MODELS_HREF } from '../resources/hrefs.js';
import { formatRetryClock, formatRetryWhen } from './retry-copy.js';
import { quotaWaitWord } from './status-words.js';

export const DISMISSED_QUOTA_STORAGE_KEY = 'cairn.dismissedQuotaNotice';

export interface QuotaNoticeInfo {
  lane: string;
  kind: 'quota' | 'capacity';
  kindText: string;
  providerId?: string;
  exhaustedProviders?: string[];
  modelId?: string | null;
  count: number;
  probe: string;
  probeAt: number;
  todoIds?: string[];
  taskKeys?: string[];
}

export interface DismissedQuotaEntry {
  providerId: string;
  taskKeys: string[];
}

export type DismissedQuotaState = Record<string, DismissedQuotaEntry>;

export function canonicalQuotaProvider(id: string): string {
  return id === 'claude' ? 'claude-code' : id;
}

export function quotaTaskKey(todo: Pick<TodoRecord, 'id' | 'latestBuildId'>): string {
  return `${todo.id}:${todo.latestBuildId ?? ''}`;
}

export function quotaNoticeLaneKey(info: Pick<QuotaNoticeInfo, 'lane' | 'kind'>): string {
  return `${info.lane}|${info.kind}`;
}

function addUnique(list: string[], value: string): void {
  if (!list.includes(value)) list.push(value);
}

export function quotaNoticeInfo(
  todos: readonly TodoRecord[],
  archivedProjectIds: ReadonlySet<string> = new Set(),
): QuotaNoticeInfo[] | null {
  const groups = new Map<string, QuotaNoticeInfo>();
  for (const todo of todos) {
    const quota = todo.quotaWait;
    if (quota == null) continue;
    if (todo.archivedAt != null || isEndPhase(todo.phase)) continue;
    if (todo.projectId != null && archivedProjectIds.has(todo.projectId)) continue;
    const lane = quota.label ?? quota.providerId;
    const key = `${lane}|${quota.kind}`;
    const kindText = quotaWaitWord(quota.kind);
    const probe = formatRetryClock(quota.probeAt);
    const taskKey = quotaTaskKey(todo);
    const executionProvider = todo.execution?.provider ?? quota.providerId;
    const todoProviders = [
      canonicalQuotaProvider(executionProvider),
      ...(quota.providerId !== 'pi' ? [canonicalQuotaProvider(quota.providerId)] : []),
    ];
    const previous = groups.get(key);
    if (previous === undefined) {
      const exhaustedProviders: string[] = [];
      for (const provider of todoProviders) addUnique(exhaustedProviders, provider);
      groups.set(key, {
        lane,
        kind: quota.kind,
        kindText,
        providerId: quota.providerId,
        exhaustedProviders,
        modelId: quota.modelId ?? null,
        count: 1,
        probe,
        probeAt: quota.probeAt,
        todoIds: [todo.id],
        taskKeys: [taskKey],
      });
      continue;
    }
    previous.count += 1;
    previous.todoIds ??= [];
    addUnique(previous.todoIds, todo.id);
    previous.taskKeys ??= [];
    addUnique(previous.taskKeys, taskKey);
    previous.exhaustedProviders ??= [];
    for (const provider of todoProviders) addUnique(previous.exhaustedProviders, provider);
    if (previous.modelId !== (quota.modelId ?? null)) previous.modelId = null;
    if (quota.probeAt < previous.probeAt) {
      previous.probeAt = quota.probeAt;
      previous.probe = probe;
    }
  }
  return groups.size === 0 ? null : [...groups.values()];
}

export function quotaNoticeFingerprint(infos: readonly QuotaNoticeInfo[]): string {
  return infos.map(quotaNoticeLaneKey).sort().join(';');
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseDismissedQuotaState(raw: string | null): DismissedQuotaState {
  if (raw === null || raw === '') return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainObject(parsed) || parsed.v !== 1 || !isPlainObject(parsed.lanes)) return {};
    const state: DismissedQuotaState = {};
    for (const [laneKey, entry] of Object.entries(parsed.lanes)) {
      if (
        !isPlainObject(entry) ||
        typeof entry.providerId !== 'string' ||
        !Array.isArray(entry.taskKeys)
      ) {
        continue;
      }
      const taskKeys = [
        ...new Set(
          entry.taskKeys.filter((item): item is string => typeof item === 'string' && item !== ''),
        ),
      ];
      if (taskKeys.length === 0) continue;
      state[laneKey] = { providerId: entry.providerId, taskKeys };
    }
    return state;
  } catch {
    return {};
  }
}

export function serializeDismissedQuotaState(state: DismissedQuotaState): string | null {
  return Object.keys(state).length === 0 ? null : JSON.stringify({ v: 1, lanes: state });
}

export function visibleQuotaInfos(
  infos: readonly QuotaNoticeInfo[] | null,
  dismissed: DismissedQuotaState,
): QuotaNoticeInfo[] | null {
  if (infos === null) return null;
  const visible = infos.filter((info) => !Object.hasOwn(dismissed, quotaNoticeLaneKey(info)));
  return visible.length === 0 ? null : visible;
}

export function dismissQuotaLanes(
  prior: DismissedQuotaState,
  infos: readonly QuotaNoticeInfo[],
): DismissedQuotaState {
  if (infos.length === 0) return prior;
  const next: DismissedQuotaState = { ...prior };
  for (const info of infos) {
    const key = quotaNoticeLaneKey(info);
    const existing = next[key];
    const mergedKeys = [...new Set([...(existing?.taskKeys ?? []), ...(info.taskKeys ?? [])])];
    next[key] = {
      providerId: info.providerId ?? existing?.providerId ?? info.lane,
      taskKeys: mergedKeys,
    };
  }
  return next;
}

function sameProviderLane(todo: TodoRecord, dismissedProviderId: string): boolean {
  const target = canonicalQuotaProvider(dismissedProviderId);
  const provider = todo.execution?.provider;
  const runtime = todo.execution?.runtime;
  if (provider === undefined && runtime === undefined) return true;
  if (provider !== undefined && canonicalQuotaProvider(provider) === target) return true;
  if (runtime !== undefined && canonicalQuotaProvider(runtime) === target) return true;
  return false;
}

export function pruneDismissedQuotaState(
  dismissed: DismissedQuotaState,
  todos: readonly TodoRecord[],
  archivedProjectIds: ReadonlySet<string>,
  activeInfos: readonly QuotaNoticeInfo[] | null,
): DismissedQuotaState {
  const keys = Object.keys(dismissed);
  if (keys.length === 0) return dismissed;
  const activeByLane = new Map(
    (activeInfos ?? []).map((info) => [quotaNoticeLaneKey(info), info] as const),
  );
  const todoByTaskKey = new Map(todos.map((item) => [quotaTaskKey(item), item] as const));
  let changed = false;
  const next: DismissedQuotaState = {};
  for (const laneKey of keys) {
    const entry = dismissed[laneKey];
    if (entry === undefined) continue;
    const active = activeByLane.get(laneKey);
    if (active !== undefined) {
      const merged = [...new Set([...entry.taskKeys, ...(active.taskKeys ?? [])])];
      if (merged.length !== entry.taskKeys.length) changed = true;
      next[laneKey] =
        merged.length === entry.taskKeys.length ? entry : { ...entry, taskKeys: merged };
      continue;
    }
    const stillInFlight = entry.taskKeys.some((taskKey) => {
      const match = todoByTaskKey.get(taskKey);
      if (match === undefined) return false;
      if (match.archivedAt != null) return false;
      if (match.projectId != null && archivedProjectIds.has(match.projectId)) return false;
      if (!isInFlightPhase(match.phase)) return false;
      return sameProviderLane(match, entry.providerId);
    });
    if (stillInFlight) {
      next[laneKey] = entry;
    } else {
      changed = true;
    }
  }
  return changed ? next : dismissed;
}

export function quotaNoticeCatalog(input: {
  infos: readonly QuotaNoticeInfo[];
  options: readonly ModelOption[];
  favorites: readonly TopModel[];
  t: TFunc;
  now: number;
}): BrowserCatalog {
  const outByProvider = new Map<string, string>();
  for (const info of input.infos) {
    const when = formatRetryWhen(info.probeAt, input.now);
    const note =
      info.kind === 'quota'
        ? input.t('额度用完 · {time} 恢复', { time: when })
        : input.t('限流中 · {time} 恢复', { time: when });
    const providers =
      info.exhaustedProviders !== undefined && info.exhaustedProviders.length > 0
        ? info.exhaustedProviders
        : [canonicalQuotaProvider(info.providerId ?? info.lane)];
    for (const provider of providers) {
      if (!outByProvider.has(provider)) outByProvider.set(provider, note);
    }
  }
  const stale = staleRowState(input.t);
  const rowState = (option: ModelOption) => {
    const outNote = outByProvider.get(canonicalQuotaProvider(option.provider));
    if (outNote !== undefined) {
      return {
        disabled: true,
        note: outNote,
        wholeProviderOut: outNote,
      };
    }
    return stale(option);
  };
  let firstAvailable: ModelOption | undefined;
  for (const fav of input.favorites) {
    const matched = input.options.find(
      (option) =>
        option.provider === fav.provider &&
        option.modelId === fav.modelId &&
        !rowState(option).disabled,
    );
    if (matched !== undefined) {
      firstAvailable = matched;
      break;
    }
  }
  firstAvailable ??= input.options.find((option) => !rowState(option).disabled);
  return {
    options: input.options,
    pinned: input.favorites,
    current: null,
    inUse:
      firstAvailable === undefined
        ? null
        : { provider: firstAvailable.provider, modelId: firstAvailable.modelId },
    rowState,
  };
}

function QuotaSwitchModelBody({
  infos,
  todoCount,
  nav,
  sheet,
  onPick,
  onLeave,
}: {
  infos: readonly QuotaNoticeInfo[];
  todoCount: number;
  nav: BrowserNav;
  sheet: boolean;
  onPick: (model: TopModel) => void;
  onLeave: () => void;
}) {
  const { t } = useI18n();
  const { options, favorites, loading } = useModelCatalog();
  return (
    <>
      <ModelBrowser
        key={loading ? 'loading' : 'ready'}
        catalog={quotaNoticeCatalog({ infos, options, favorites, t, now: Date.now() })}
        nav={nav}
        label={t('切换模型')}
        loading={loading}
        sheet={sheet}
        onPick={(option) => onPick(chosenRef(option, favorites))}
      />
      <div className="flex flex-none items-center justify-between gap-2 border-t border-border px-3 py-2 text-caption text-content-secondary">
        <span data-testid="quota-notice-switch-footnote">
          {todoCount === 1
            ? t('切换后立即用新模型继续这个任务')
            : t('将为这 {count} 个暂停任务切换模型并继续', { count: todoCount })}
        </span>
        <Link
          to={FREQUENT_MODELS_HREF}
          data-testid="quota-notice-edit-favorites"
          className="flex flex-none items-center text-(--text-secondary) hover:text-foreground focus-visible:rounded-(--radius-tile) outline-none"
          onClick={onLeave}
        >
          {t('编辑常用模型')}
          <ChevronRight aria-hidden className="size-4" />
        </Link>
      </div>
    </>
  );
}

function QuotaSwitchModelAction({
  infos,
  todoIds,
  switching,
  onSwitchModel,
}: {
  infos: readonly QuotaNoticeInfo[];
  todoIds: string[];
  switching: boolean;
  onSwitchModel: (model: TopModel, todoIds: string[]) => void;
}) {
  const { t } = useI18n();
  return (
    <ModelPickerPopup
      side="top"
      align="end"
      popupTestId="quota-notice-switch-model-picker"
      trigger={{
        label: t('切换模型'),
        testId: 'quota-notice-switch-model',
        disabled: switching,
        className: COMPOSER_NOTICE_ACTION_CLS,
        content: switching ? (
          <>
            <RingSpinner data-icon="inline-start" />
            {t('正在切换…')}
          </>
        ) : (
          t('切换模型')
        ),
        render: <Button variant="secondary" size="sm" aria-busy={switching || undefined} />,
      }}
    >
      {({ nav, sheet, close }) => (
        <QuotaSwitchModelBody
          infos={infos}
          todoCount={todoIds.length}
          nav={nav}
          sheet={sheet}
          onPick={(model) => {
            onSwitchModel(model, todoIds);
            close();
          }}
          onLeave={close}
        />
      )}
    </ModelPickerPopup>
  );
}

export function QuotaNotice({
  infos,
  onDismiss,
  onSwitchModel,
  switching = false,
}: {
  infos: QuotaNoticeInfo[];
  onDismiss?: (() => void) | undefined;
  onSwitchModel?: ((model: TopModel, todoIds: string[]) => void) | undefined;
  switching?: boolean | undefined;
}) {
  const { t } = useI18n();
  const single = infos.length === 1 ? infos[0] : null;
  const totalCount = infos.reduce((sum, item) => sum + item.count, 0);
  const earliest = infos.reduce((min, item) => (item.probeAt < min.probeAt ? item : min)).probeAt;
  const todoIds = [...new Set(infos.flatMap((item) => item.todoIds ?? []))];
  const label =
    single != null
      ? `${single.lane} ${t(single.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
          count: single.count,
          time: formatRetryWhen(single.probeAt),
        })}`
      : `${t('{count} 个任务额度用完', { count: totalCount })} · ${t('最早 {probe} 恢复', {
          probe: formatRetryWhen(earliest),
        })}`;
  const resume = t('额度恢复前，这些任务停在原处；和 Coordinator 的对话不受影响。');
  const why =
    single != null
      ? resume
      : `${infos
          .map(
            (item) =>
              `${item.lane} ${t(item.kindText)} · ${t('{count} 个任务 · {time} 恢复', {
                count: item.count,
                time: formatRetryWhen(item.probeAt),
              })}`,
          )
          .join(t('；'))}${t('。')}${resume}`;
  return (
    <ComposerNotice
      icon={Clock}
      tone="waiting"
      testId="quota-notice"
      data-quota-banner=""
      title={label}
      why={why}
      actions={
        onSwitchModel !== undefined && todoIds.length > 0 ? (
          <QuotaSwitchModelAction
            infos={infos}
            todoIds={todoIds}
            switching={switching}
            onSwitchModel={onSwitchModel}
          />
        ) : undefined
      }
      onDismiss={onDismiss}
      dismissTestId="quota-notice-dismiss"
    />
  );
}
