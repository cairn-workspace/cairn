import {
  OAUTH_FAMILIES,
  PRESET_GROUPS,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_DEFAULTS,
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_XAI_PRESET,
  type PresetGroup,
  type ProbeProviderModelsRequest,
  type ProbeProviderModelsResult,
  type ProviderApi,
  type ProviderFailure,
  type ProviderModel,
} from '@cairn/shared';
import { ArrowLeft, Search } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { AntigravityMark, ClaudeMark, DevinMark } from '../components/brand-marks.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { InfoTip } from '../components/info-tip.js';
import type { FoundProviderImport } from '../components/providers/found-providers.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DIALOG_TITLE_CLS, DialogShell } from '../components/ui/dialog-shell.js';
import { Field, FieldError, FieldTitle } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { InputGroup, InputGroupAddon, InputGroupInput } from '../components/ui/input-group.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { useI18n } from '../i18n/provider.js';
import { PlusSmall } from '../icons/index.js';
import type { SignInParts } from './device-sign-in.js';
import { ProviderConnectionDisclosure } from './provider-connection-disclosure.js';
import { ProviderModelChips, pickedModels } from './provider-model-list.js';
import { partitionQuickStartRows, showClaudeSubscriptionPrereq } from './provider-picker-tiers.js';
import { ProviderPresetIcon, presetMarkOf } from './provider-preset-icon.js';
import { autoSelectedModelIds, mergeProbeModels } from './provider-probe.js';

const FIELD_TITLE_CLS = 'text-ui font-medium text-foreground';

const PICKER_ROW_CLS =
  'h-10 pointer-coarse:h-11 w-full justify-start gap-2 rounded-md px-2.5 text-left text-ui font-normal text-foreground hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover) disabled:text-content-tertiary disabled:opacity-100';

const PICKER_TILE_CLS =
  'flex size-7 flex-none items-center justify-center rounded-(--radius-control) bg-card text-caption font-semibold ring-1 ring-border';

const PICKER_GROUP_CLS = 'm-0 flex min-w-0 flex-col border-0 p-0';

const PICKER_GROUP_HEAD_CLS = 'px-2.5 pt-3 pb-1 text-caption font-medium text-content-tertiary';

const GROUP_LABEL: Record<PresetGroup | '其他', string> = {
  subscription: '订阅',
  vendor: '模型厂商',
  cloud: '云平台',
  inference: '推理平台',
  gateway: '网关与聚合',
  其他: '其他',
};

const GROUP_HINTS: Record<PresetGroup | '其他', string> = {
  subscription: '包月套餐：用登录或套餐密钥连接',
  vendor: '厂商直连的 API',
  cloud: '云厂商托管的模型',
  inference: '按量计费的第三方推理',
  gateway: '一个密钥访问多家模型',
  其他: '自己的 OpenAI 兼容端点',
};

const API_OPTIONS: readonly { value: ProviderApi; label: string }[] = [
  { value: 'openai-completions', label: 'OpenAI Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
];

const PRESET_LABELS = PROVIDER_PRESET_LABELS;

const matchesQuery = (label: string, query: string) =>
  query.trim() === '' || label.includes(query.trim().toLowerCase());

const BASE_URL_PLACEHOLDER = /\{[A-Za-z_]+\}/;

function slugFromLabel(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '');
}

function connectionSummary(
  connection: { baseUrl: string; api: ProviderApi; authHeader: boolean },
  t: (source: string) => string,
): string {
  let host = '';
  try {
    host = new URL(connection.baseUrl).host;
  } catch {
    return t('填写 Base URL 和协议');
  }
  const protocol = API_OPTIONS.find((option) => option.value === connection.api)?.label ?? '';
  return [host, protocol, connection.authHeader ? 'Bearer' : t('原生鉴权')].join(' · ');
}

type ProbeState =
  | { phase: 'idle' }
  | { phase: 'loading' }
  | { phase: 'ok'; count: number; fallback: boolean }
  | { phase: 'error'; failure: ProviderFailure; detail: string | null };

const PROBE_DEBOUNCE_MS = 500;

function simulateProbe(presetId: string, apiKey: string): ProbeProviderModelsResult {
  if (apiKey.length < 8) {
    return { status: 'failed', failure: 'auth', httpStatus: 401, detail: 'Invalid API key' };
  }
  const known = PROVIDER_PRESET_DEFAULTS[presetId]?.models ?? [];
  return {
    status: 'ok',
    models: known.map((model) => ({ id: model.id, name: model.name })),
    detail: null,
  };
}

function probeErrorMessage(
  state: Extract<ProbeState, { phase: 'error' }>,
  t: (source: string, params?: Record<string, string | number>) => string,
): string {
  const sentence =
    state.failure === 'auth'
      ? t('密钥被服务商拒绝，请检查后重试。')
      : state.failure === 'rate-limit'
        ? t('请求太频繁，请稍后重试。')
        : state.failure === 'timeout'
          ? t('服务商响应超时，请重试。')
          : state.failure === 'invalid'
            ? t('服务商返回的模型列表无法识别。')
            : state.failure === 'network'
              ? t('无法连接服务商，请检查网络后重试。')
              : state.failure === 'not-found'
                ? t('服务商没有提供模型列表。')
                : t('服务商返回错误。');
  return state.detail === null ? sentence : `${sentence} ${state.detail}`;
}

const WIRED_OAUTH_IDS: ReadonlySet<string> = new Set([
  ...OAUTH_FAMILIES.map((f) => f.presetId),
  PROVIDER_CODEX_PRESET.id,
]);

const PRESET_ROWS = PROVIDER_PRESET_IDS.map((id) => ({
  id,
  label: PRESET_LABELS[id],
  group: PROVIDER_PRESET_GROUP[id],
  oauth: (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(id),
}))
  .filter((row) => !row.oauth || WIRED_OAUTH_IDS.has(row.id))
  .sort((a, b) => a.label.localeCompare(b.label, 'en'));

function FoundMark({ providerId, label }: { providerId: string; label: string }) {
  const Mark = presetMarkOf(providerId);
  return Mark === undefined ? label.slice(0, 1).toUpperCase() : <Mark width={16} height={16} />;
}

function GroupLegend({ group, inline }: { group: PresetGroup | '其他'; inline: boolean }) {
  const { t } = useI18n();
  return (
    <legend className={PICKER_GROUP_HEAD_CLS}>
      {inline ? (
        t(GROUP_LABEL[group])
      ) : (
        <span className="inline-flex items-center gap-1">
          {t(GROUP_LABEL[group])}
          <InfoTip info={t(GROUP_HINTS[group])} />
        </span>
      )}
    </legend>
  );
}

interface CreateProviderDialogProps {
  open?: boolean;
  inline?: boolean;
  testId?: string;
  lead?: ReactNode;
  found?: FoundProviderImport;
  claudeCodeFound?: boolean;
  onClose: () => void;
  pending?: boolean;
  onCreate?: (body: {
    providerId: string;
    label: string;
    baseUrl: string;
    api: ProviderApi;
    authHeader?: boolean;
    models?: ProviderModel[];
    apiKey?: string;
  }) => void;
  onConnect?: (presetId: string) => void;
  oauthSignIn: boolean;
  connectPending?: boolean;
  connectError?: string | null;
  onPickClaudeSubscription?: () => void;
  onPickDevinSubscription?: () => void;
  onPickAntigravitySubscription?: () => void;
  onXaiSignIn?: () => void;
  onCodexSignIn?: () => void;
  signIn?: SignInParts | null;
  probeModels?: (body: ProbeProviderModelsRequest) => Promise<ProbeProviderModelsResult>;
}

export function CreateProviderDialog({
  open,
  inline = false,
  testId,
  lead,
  found,
  claudeCodeFound,
  onClose,
  pending,
  onCreate,
  onConnect,
  oauthSignIn,
  connectPending,
  connectError,
  onPickClaudeSubscription,
  onPickDevinSubscription,
  onPickAntigravitySubscription,
  onXaiSignIn,
  onCodexSignIn,
  signIn = null,
  probeModels,
}: CreateProviderDialogProps) {
  const { t } = useI18n();
  const [view, setView] = useState<'picker' | 'form'>('picker');
  const [query, setQuery] = useState('');
  const [preset, setPreset] = useState<{ id: string; label: string } | null>(null);
  const [providerId, setProviderId] = useState('');
  const [idEdited, setIdEdited] = useState(false);
  const [label, setLabel] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [api, setApi] = useState<ProviderApi>('openai-completions');
  const [apiKey, setApiKey] = useState('');
  const [authHeader, setAuthHeader] = useState(true);
  const [catalog, setCatalog] = useState<ProviderModel[]>([]);
  const [modelIds, setModelIds] = useState<string[]>([]);
  const [connectionOpen, setConnectionOpen] = useState(false);
  const [probe, setProbe] = useState<ProbeState>({ phase: 'idle' });
  const probeSeq = useRef(0);
  const probeCall = useRef(probeModels);
  useEffect(() => {
    probeCall.current = probeModels;
  }, [probeModels]);

  const baseUrlHasPlaceholder = BASE_URL_PLACEHOLDER.test(baseUrl);
  const presetDefaults = preset === null ? undefined : PROVIDER_PRESET_DEFAULTS[preset.id];
  const ready =
    preset !== null
      ? label.trim() !== '' && !baseUrlHasPlaceholder && probe.phase === 'ok' && modelIds.length > 0
      : providerId.trim() !== '' &&
        label.trim() !== '' &&
        baseUrl.trim() !== '' &&
        !baseUrlHasPlaceholder &&
        modelIds.length > 0;

  useEffect(() => {
    if (open) return;
    setView('picker');
    setQuery('');
    setPreset(null);
    setProviderId('');
    setIdEdited(false);
    setLabel('');
    setBaseUrl('');
    setApi('openai-completions');
    setApiKey('');
    setAuthHeader(true);
    setCatalog([]);
    setModelIds([]);
    setConnectionOpen(false);
    setProbe({ phase: 'idle' });
    probeSeq.current += 1;
  }, [open]);

  const q = query.trim().toLowerCase();
  const shownLabel = (row: (typeof PRESET_ROWS)[number]) =>
    row.group === 'subscription' ? t(row.label) : row.label;
  const foundRows = (found?.rows ?? []).filter(
    (row) => q === '' || row.label.toLowerCase().includes(q) || row.providerId.includes(q),
  );
  const rows = PRESET_ROWS.filter(
    (row) =>
      (oauthSignIn || row.id === PROVIDER_CODEX_PRESET.id || !row.oauth) &&
      (q === '' ||
        shownLabel(row).toLowerCase().includes(q) ||
        row.label.toLowerCase().includes(q) ||
        row.id.includes(q)),
  );
  const { quickStart: quickStartRows, rest: regularRows } = partitionQuickStartRows(
    rows,
    inline,
    query,
  );
  const renderPresetRow = (row: (typeof PRESET_ROWS)[number], recommended = false) => (
    <Button
      key={row.id}
      variant="ghost"
      data-preset-id={row.id}
      className={PICKER_ROW_CLS}
      disabled={row.oauth && connectPending === true}
      onClick={() => {
        if (!row.oauth) enterForm({ id: row.id, label: row.label });
        else if (row.id === PROVIDER_CODEX_PRESET.id)
          onCodexSignIn != null ? onCodexSignIn() : onClose();
        else onConnect != null ? onConnect(row.id) : onClose();
      }}
    >
      <span aria-hidden className={PICKER_TILE_CLS}>
        <ProviderPresetIcon id={row.id} />
      </span>
      <span className="min-w-0 truncate">{shownLabel(row)}</span>
      {recommended && (
        <span className="ml-auto flex-none text-caption text-content-tertiary">
          {t('Coordinator 可直接用')}
        </span>
      )}
    </Button>
  );

  const enterForm = (entry: { id: string; label: string } | null) => {
    const defaults = entry === null ? undefined : PROVIDER_PRESET_DEFAULTS[entry.id];
    setPreset(entry);
    setProviderId(entry?.id ?? '');
    setIdEdited(entry !== null);
    setLabel(entry?.label ?? '');
    setBaseUrl(defaults?.baseUrl ?? '');
    setApi(defaults?.api ?? 'openai-completions');
    setApiKey('');
    setAuthHeader(defaults?.authHeader ?? true);
    setCatalog(defaults?.models ?? []);
    setModelIds([]);
    setConnectionOpen(false);
    setProbe({ phase: 'idle' });
    probeSeq.current += 1;
    setView('form');
  };

  useEffect(() => {
    if (view !== 'form' || preset === null) return;
    const key = apiKey.trim();
    if (key === '' || baseUrlHasPlaceholder) {
      probeSeq.current += 1;
      setProbe({ phase: 'idle' });
      setModelIds([]);
      return;
    }
    probeSeq.current += 1;
    const seq = probeSeq.current;
    setProbe({ phase: 'loading' });
    const timer = window.setTimeout(() => {
      const request: ProbeProviderModelsRequest = {
        providerId: preset.id,
        baseUrl,
        api,
        authHeader,
        apiKey: key,
      };
      const reply =
        probeCall.current === undefined
          ? Promise.resolve(simulateProbe(preset.id, key))
          : probeCall.current(request);
      reply
        .then((answer) => {
          if (probeSeq.current !== seq) return;
          if (answer.status === 'failed') {
            setProbe({ phase: 'error', failure: answer.failure, detail: answer.detail });
            setCatalog([]);
            setModelIds([]);
            return;
          }
          const models = mergeProbeModels(answer.models, presetDefaults?.models ?? []);
          setCatalog(models);
          setModelIds(autoSelectedModelIds(models, presetDefaults?.picks ?? []));
          setProbe({
            phase: 'ok',
            count: answer.models.length,
            fallback: answer.status === 'fallback',
          });
        })
        .catch(() => {
          if (probeSeq.current !== seq) return;
          setProbe({ phase: 'error', failure: 'network', detail: null });
          setCatalog([]);
          setModelIds([]);
        });
    }, PROBE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [apiKey, baseUrl, api, authHeader, view, preset, presetDefaults, baseUrlHasPlaceholder]);

  useEffect(() => {
    if (view !== 'form' || preset !== null || probeCall.current === undefined) return;
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl === '' || baseUrlHasPlaceholder) return;
    let parsed: URL;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return;
    probeSeq.current += 1;
    const seq = probeSeq.current;
    const key = apiKey.trim();
    const timer = window.setTimeout(() => {
      if (probeCall.current === undefined) return;
      void probeCall
        .current({
          providerId: providerId.trim() || 'custom',
          baseUrl: trimmedUrl,
          api,
          authHeader,
          ...(key !== '' ? { apiKey: key } : {}),
        })
        .then((answer) => {
          if (probeSeq.current !== seq || answer.status !== 'ok' || answer.models.length === 0)
            return;
          const discovered: ProviderModel[] = answer.models.map((m) => ({
            id: m.id,
            name: m.name ?? m.id,
          }));
          setCatalog((prev) => {
            const seen = new Set(prev.map((m) => m.id));
            return [...prev, ...discovered.filter((m) => !seen.has(m.id))];
          });
          setModelIds((prev) => (prev.length > 0 ? prev : discovered.slice(0, 5).map((m) => m.id)));
        })
        .catch(() => undefined);
    }, PROBE_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [apiKey, baseUrl, api, authHeader, view, preset, providerId, baseUrlHasPlaceholder]);

  const submit = () => {
    if (!ready || pending === true) return;
    if (onCreate != null) {
      const named = pickedModels(catalog, modelIds);
      onCreate({
        providerId: providerId.trim(),
        label: label.trim(),
        baseUrl: baseUrl.trim(),
        api,
        authHeader,
        ...(named.length > 0 ? { models: named } : {}),
        ...(apiKey !== '' ? { apiKey } : {}),
      });
    } else {
      onClose();
    }
  };

  const footer =
    view === 'form' ? (
      <FormActions
        className="pt-0"
        primary={{
          label: t('添加'),
          onClick: submit,
          disabled: !ready || pending === true,
        }}
        secondary={{
          label: t('取消'),
          onClick: inline
            ? () => {
                setView('picker');
              }
            : onClose,
        }}
      />
    ) : undefined;
  const body =
    view === 'picker' ? (
      <div className="flex flex-col gap-3">
        {lead}
        <InputGroup className="h-8.5 rounded-md border-border bg-card shadow-xs dark:bg-input/30">
          <InputGroupAddon>
            <Search />
          </InputGroupAddon>
          <InputGroupInput
            aria-label={t('搜索服务商…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('搜索服务商…')}
            className="text-ui md:text-ui"
          />
        </InputGroup>
        {connectError != null && connectError !== '' && <FieldError>{connectError}</FieldError>}
        <div className="flex flex-col">
          {foundRows.length > 0 && found !== undefined && (
            <fieldset data-testid="local-provider-found" className={PICKER_GROUP_CLS}>
              <legend className={PICKER_GROUP_HEAD_CLS}>{t('在这台 Mac 上找到')}</legend>
              {foundRows.map((row) => (
                <Button
                  key={row.providerId}
                  variant="ghost"
                  data-testid={`local-provider-import-${row.providerId}`}
                  className={PICKER_ROW_CLS}
                  disabled={found.busy !== null}
                  onClick={() =>
                    void found.importRow(row).then((imported) => {
                      if (imported) onClose();
                    })
                  }
                >
                  <span aria-hidden className={PICKER_TILE_CLS}>
                    <FoundMark providerId={row.providerId} label={row.label} />
                  </span>
                  <span className="min-w-0 truncate">{row.label}</span>
                  <span className="min-w-0 truncate text-content-tertiary">
                    {row.source === 'opencode' ? t('来自 OpenCode') : t('来自 Pi')}
                  </span>
                  <span className="ml-auto flex flex-none items-center gap-1.5 text-meta text-content-secondary">
                    {found.busy === row.providerId && <RingSpinner />}
                    {found.busy === row.providerId
                      ? t('导入中…')
                      : row.update
                        ? t('更新密钥')
                        : t('导入')}
                  </span>
                </Button>
              ))}
            </fieldset>
          )}
          {quickStartRows.length > 0 && (
            <fieldset data-testid="first-run-quick-start" className={PICKER_GROUP_CLS}>
              <legend className={PICKER_GROUP_HEAD_CLS}>{t('推荐快速开始')}</legend>
              {quickStartRows.map((row) => renderPresetRow(row, true))}
            </fieldset>
          )}
          {PRESET_GROUPS.map((group) => {
            const groupRows = regularRows.filter((row) => row.group === group);
            const claudeRow =
              group === 'subscription' &&
              onPickClaudeSubscription !== undefined &&
              matchesQuery(t('Claude 订阅').toLowerCase(), query);
            const devinRow =
              group === 'subscription' &&
              onPickDevinSubscription !== undefined &&
              matchesQuery(t('Devin 订阅').toLowerCase(), query);
            const antigravityRow =
              group === 'subscription' &&
              onPickAntigravitySubscription !== undefined &&
              matchesQuery(t('Antigravity 订阅').toLowerCase(), query);
            if (groupRows.length === 0 && !claudeRow && !devinRow && !antigravityRow) return null;
            return (
              <fieldset key={group} className={PICKER_GROUP_CLS}>
                <GroupLegend group={group} inline={inline} />
                {claudeRow && (
                  <Button
                    variant="ghost"
                    data-preset-id="claude-subscription"
                    className={PICKER_ROW_CLS}
                    onClick={onPickClaudeSubscription}
                  >
                    <span aria-hidden className={PICKER_TILE_CLS}>
                      <ClaudeMark width={16} height={16} />
                    </span>
                    <span className="min-w-0 truncate">{t('Claude 订阅')}</span>
                    {showClaudeSubscriptionPrereq(claudeCodeFound) && (
                      <span
                        data-testid="claude-subscription-prereq"
                        className="ml-auto flex-none text-caption text-content-tertiary"
                      >
                        {t('需先装 Claude Code CLI')}
                      </span>
                    )}
                  </Button>
                )}
                {devinRow && (
                  <Button
                    variant="ghost"
                    data-preset-id="devin-subscription"
                    className={PICKER_ROW_CLS}
                    onClick={onPickDevinSubscription}
                  >
                    <span aria-hidden className={PICKER_TILE_CLS}>
                      <DevinMark width={16} height={16} />
                    </span>
                    <span className="min-w-0 truncate">{t('Devin 订阅')}</span>
                  </Button>
                )}
                {antigravityRow && (
                  <Button
                    variant="ghost"
                    data-preset-id="antigravity-subscription"
                    className={PICKER_ROW_CLS}
                    onClick={onPickAntigravitySubscription}
                  >
                    <span aria-hidden className={PICKER_TILE_CLS}>
                      <AntigravityMark width={16} height={16} />
                    </span>
                    <span className="min-w-0 truncate">{t('Antigravity 订阅')}</span>
                  </Button>
                )}
                {groupRows.map((row) => renderPresetRow(row))}
              </fieldset>
            );
          })}
          <fieldset className={PICKER_GROUP_CLS}>
            <GroupLegend group="其他" inline={inline} />
            <Button variant="ghost" className={PICKER_ROW_CLS} onClick={() => enterForm(null)}>
              <span aria-hidden className={PICKER_TILE_CLS}>
                <PlusSmall />
              </span>
              {t('自定义端点')}
            </Button>
          </fieldset>
        </div>
      </div>
    ) : (
      <FormStack className="max-w-none">
        {inline && (
          <div className="flex items-center gap-1">
            <IconTooltip
              label={t('返回')}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="-ml-2 flex-none text-content-secondary"
                  onClick={() => setView('picker')}
                />
              }
            >
              <ArrowLeft aria-hidden />
            </IconTooltip>
            <span className={DIALOG_TITLE_CLS}>{t('添加服务商')}</span>
          </div>
        )}
        {preset?.id === PROVIDER_XAI_PRESET.id && (
          <Button
            type="button"
            variant="outline"
            disabled={onXaiSignIn == null}
            onClick={onXaiSignIn}
          >
            {t('用 SuperGrok 或 X Premium 登录')}
          </Button>
        )}
        <FormField label={t('名称')} htmlFor="dlg-provider-label">
          <Input
            id="dlg-provider-label"
            className={FORM_CONTROL_CLS}
            value={label}
            onChange={(event) => {
              const next = event.target.value;
              setLabel(next);
              if (preset === null && !idEdited) setProviderId(slugFromLabel(next));
            }}
          />
        </FormField>
        {preset !== null && baseUrlHasPlaceholder && (
          <FormField
            label="Base URL"
            htmlFor="dlg-provider-baseurl"
            hint={t('把 Base URL 中的占位符换成你的账户值')}
          >
            <Input
              id="dlg-provider-baseurl"
              className={FORM_CONTROL_CLS}
              value={baseUrl}
              onChange={(event) => setBaseUrl(event.target.value)}
              placeholder="https://api.example.com/v1"
            />
          </FormField>
        )}
        <FormField
          label={t('API 密钥')}
          htmlFor="dlg-provider-apikey"
          hint={t('密钥将加密存储，保存后无法再次查看。')}
        >
          <Input
            id="dlg-provider-apikey"
            className={FORM_CONTROL_CLS}
            type="password"
            spellCheck={false}
            value={apiKey}
            onChange={(event) => setApiKey(event.target.value)}
            placeholder={preset === null ? t('无密钥网关可留空') : t('粘贴 API 密钥')}
          />
        </FormField>
        {preset !== null && (
          <div
            data-testid="provider-key-status"
            data-phase={probe.phase}
            className="flex min-h-5 items-center text-meta text-content-tertiary"
          >
            {probe.phase === 'loading' && (
              <span className="inline-flex items-center gap-1.5">
                <RingSpinner className="size-3.5" />
                {t('正在验证密钥并读取模型…')}
              </span>
            )}
            {probe.phase === 'ok' && (
              <span>
                {probe.fallback
                  ? t('服务商未提供模型列表，已使用内置列表（{n} 个）', { n: probe.count })
                  : t('已读取 {n} 个模型', { n: probe.count })}
              </span>
            )}
            {probe.phase === 'error' && (
              <FieldError className="text-meta [overflow-wrap:anywhere]">
                {probeErrorMessage(probe, t)}
              </FieldError>
            )}
          </div>
        )}
        {preset === null && (
          <>
            <ProviderConnectionDisclosure
              open={connectionOpen}
              onOpenChange={setConnectionOpen}
              summary={connectionSummary({ baseUrl, api, authHeader }, t)}
            >
              <FormField label={t('服务商 ID')} htmlFor="dlg-provider-id">
                <Input
                  id="dlg-provider-id"
                  className={FORM_CONTROL_CLS}
                  value={providerId}
                  onChange={(event) => {
                    setIdEdited(true);
                    setProviderId(event.target.value);
                  }}
                  placeholder={t('例如 my-relay')}
                />
              </FormField>
              <FormField
                label="Base URL"
                htmlFor="dlg-provider-baseurl"
                hint={baseUrlHasPlaceholder ? t('把 Base URL 中的占位符换成你的账户值') : undefined}
              >
                <Input
                  id="dlg-provider-baseurl"
                  className={FORM_CONTROL_CLS}
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder="https://api.example.com/v1"
                />
              </FormField>
              <FormField label={t('API 协议')} htmlFor="dlg-provider-api">
                <Select
                  value={api}
                  onValueChange={(next) => {
                    if (next !== null) setApi(next as ProviderApi);
                  }}
                >
                  <SelectTrigger id="dlg-provider-api" className={FORM_CONTROL_CLS}>
                    <SelectValue>
                      {API_OPTIONS.find((option) => option.value === api)?.label}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent aria-label={t('API 协议')}>
                    {API_OPTIONS.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </FormField>
              <div>
                {/* biome-ignore lint/a11y/noLabelWithoutControl: Base UI Checkbox.Root renders its hidden native input inside this label at runtime; the static check cannot see through the component. */}
                <label className="inline-flex w-fit cursor-pointer items-center gap-2">
                  <Checkbox
                    id="dlg-provider-authheader"
                    checked={authHeader}
                    onCheckedChange={setAuthHeader}
                    aria-label={t('使用 Bearer 认证头（关闭时使用服务商默认认证方式）')}
                  />
                  <span className="text-ui text-foreground">
                    {t('使用 Bearer 认证头（关闭时使用服务商默认认证方式）')}
                  </span>
                </label>
              </div>
            </ProviderConnectionDisclosure>
            <Field>
              <FieldTitle className={FIELD_TITLE_CLS}>{t('模型')}</FieldTitle>
              <ProviderModelChips
                catalog={catalog}
                selected={modelIds}
                onSelectedChange={setModelIds}
              />
            </Field>
          </>
        )}
      </FormStack>
    );
  if (inline) {
    return (
      <section
        data-testid={testId}
        aria-label={signIn?.title ?? t('添加服务商')}
        className="flex flex-col gap-4"
      >
        {signIn?.body ?? body}
        {signIn?.footer ?? footer}
      </section>
    );
  }
  return (
    <DialogShell
      title={signIn?.title ?? t('添加服务商')}
      open={open}
      busy={pending === true}
      onClose={signIn?.onCancel ?? onClose}
      onBack={view === 'form' && signIn === null ? () => setView('picker') : undefined}
      size={signIn !== null ? 's' : 'l'}
      footer={signIn?.footer ?? footer}
    >
      {signIn?.body ?? body}
    </DialogShell>
  );
}
