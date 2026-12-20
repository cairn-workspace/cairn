import {
  type AccountVendor,
  isValidProviderBaseUrl,
  type ProbeProviderModelsRequest,
  type ProbeProviderModelsResult,
  type ProviderFailure,
} from '@cairn/shared';
import {
  OAUTH_FAMILIES,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  PROVIDER_XAI_PRESET,
  type ProviderApi,
  type ProviderModel,
} from '@cairn/shared/provider-preset-meta';
import { cn } from 'cn';
import { ArrowLeft, ChevronRight, CreditCard, KeyRound, Server } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import type { AccountHost } from '../api/runner-accounts.js';
import { HostLabel } from '../components/accounts/account-parts.js';
import { providerMatchesVendor, VENDOR_MARKS } from '../components/accounts/account-vendors.js';
import { FORM_CONTROL_CLS, FormActions, FormField, FormStack } from '../components/form-layout.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import type { FoundProviderImport } from '../components/providers/found-providers.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DIALOG_TITLE_CLS, DialogShell } from '../components/ui/dialog-shell.js';
import { Field, FieldError, FieldTitle } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { SearchField, SearchInput } from '../components/ui/search-field.js';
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
import { BASE_URL_PLACEHOLDER, presetNeedsBaseUrlInput } from './provider-base-url.js';
import { ProviderConnectionDisclosure } from './provider-connection-disclosure.js';
import { ProviderModelChips, pickedModels } from './provider-model-list.js';
import { pickerSectionForGroup } from './provider-picker-tiers.js';
import { ProviderPresetIcon, presetMarkOf } from './provider-preset-icon.js';
import { autoSelectedModelIds, mergeProbeModels } from './provider-probe.js';

const FIELD_TITLE_CLS = 'text-ui font-medium text-foreground';

export const PICKER_ROW_CLS =
  'h-10 pointer-coarse:h-11 w-full justify-start gap-2 rounded-(--radius-control) px-2.5 text-left text-ui font-normal text-foreground hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover) disabled:text-content-secondary disabled:opacity-100';

export const PICKER_TILE_CLS =
  'flex size-7 flex-none items-center justify-center rounded-(--radius-control) bg-card text-caption font-semibold ring-1 ring-border';

export const PICKER_GROUP_CLS = 'm-0 flex min-w-0 flex-col border-0 p-0';

export const PICKER_GROUP_HEAD_CLS =
  'px-2.5 pt-3 pb-1 text-caption font-medium text-content-secondary';

const API_OPTIONS: readonly { value: ProviderApi; label: string }[] = [
  { value: 'openai-completions', label: 'OpenAI Completions' },
  { value: 'openai-responses', label: 'OpenAI Responses' },
  { value: 'anthropic-messages', label: 'Anthropic Messages' },
];

const PRESET_LABELS = PROVIDER_PRESET_LABELS;

function fnv1a32Hex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

export function slugFromLabel(value: string): string {
  const trimmed = value.trim();
  if (trimmed === '') return '';
  const ascii = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '');
  if (ascii !== '') return ascii;
  return `custom-${fnv1a32Hex(trimmed)}`;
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

const presetMetaOf = (id: string) =>
  Object.hasOwn(PROVIDER_PRESET_META, id) ? PROVIDER_PRESET_META[id] : undefined;

function simulateProbe(presetId: string, apiKey: string): ProbeProviderModelsResult {
  if (apiKey.length < 8) {
    return { status: 'failed', failure: 'auth', httpStatus: 401, detail: 'Invalid API key' };
  }
  const preset = presetMetaOf(presetId);
  const models =
    preset === undefined
      ? []
      : preset.picks.length > 0
        ? preset.picks.map((id) => ({ id, name: id }))
        : [{ id: `${presetId}-default`, name: `${presetId}-default` }];
  return {
    status: 'ok',
    models,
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

const hasOwnPresetRow = (vendor: AccountVendor, shown: readonly (typeof PRESET_ROWS)[number][]) =>
  shown.some(
    (row) => row.group === 'subscription' && providerMatchesVendor(row.id, row.label, vendor),
  );

function FoundMark({ providerId, label }: { providerId: string; label: string }) {
  const Mark = presetMarkOf(providerId);
  return Mark === undefined ? label.slice(0, 1).toUpperCase() : <Mark width={16} height={16} />;
}

interface CreateProviderDialogProps {
  open?: boolean;
  inline?: boolean;
  testId?: string;
  lead?: ReactNode;
  found?: FoundProviderImport;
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
  showSignedIn?: boolean;
  connectPending?: boolean;
  connectError?: string | null;
  onXaiSignIn?: () => void;
  onCodexSignIn?: () => void;
  accounts?: {
    vendors: readonly AccountVendor[];
    status: (vendor: AccountVendor) => string;
    onPick: (vendor: AccountVendor) => void;
    detected?: DetectedSubscriptions;
  };
  signIn?: SignInParts | null;
  probeModels?: (body: ProbeProviderModelsRequest) => Promise<ProbeProviderModelsResult>;
}

export interface DetectedSubscription {
  readonly key: string;
  readonly host: AccountHost;
  readonly vendor: AccountVendor;
  readonly identity?: string;
  readonly blocked?: string;
}

export interface DetectedSubscriptions {
  readonly rows: readonly DetectedSubscription[];
  readonly hosts: readonly AccountHost[];
  readonly importing: boolean;
  readonly importRows: (rows: readonly DetectedSubscription[]) => Promise<void>;
}

const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434/v1';

type PickerDirectory = 'root' | 'subscription' | 'api-key' | 'ollama';

export function CreateProviderDialog({
  open,
  inline = false,
  testId,
  lead,
  found,
  onClose,
  pending,
  onCreate,
  onConnect,
  oauthSignIn,
  showSignedIn = false,
  connectPending,
  connectError,
  onXaiSignIn,
  onCodexSignIn,
  accounts,
  signIn = null,
  probeModels,
}: CreateProviderDialogProps) {
  const { t } = useI18n();
  const [view, setView] = useState<'picker' | 'form'>('picker');
  const [directory, setDirectory] = useState<PickerDirectory>('root');
  const [skippedDetected, setSkippedDetected] = useState<ReadonlySet<string>>(() => new Set());
  const [untickedDetected, setUntickedDetected] = useState<ReadonlySet<string>>(() => new Set());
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
  const [customProbe, setCustomProbe] = useState<
    { phase: 'idle' } | { phase: 'loading' } | { phase: 'ok'; count: number } | { phase: 'error' }
  >({ phase: 'idle' });
  const probeSeq = useRef(0);
  const probeCall = useRef(probeModels);
  useEffect(() => {
    probeCall.current = probeModels;
  }, [probeModels]);

  const baseUrlHasPlaceholder = BASE_URL_PLACEHOLDER.test(baseUrl);
  const baseUrlValid = isValidProviderBaseUrl(baseUrl);
  const baseUrlInvalid = baseUrl.trim() !== '' && !baseUrlHasPlaceholder && !baseUrlValid;
  const presetDefaults = preset === null ? undefined : presetMetaOf(preset.id);
  const showPresetBaseUrl = preset !== null && presetNeedsBaseUrlInput(presetDefaults?.baseUrl);
  const ready =
    preset !== null
      ? label.trim() !== '' && baseUrlValid && probe.phase === 'ok' && modelIds.length > 0
      : providerId.trim() !== '' && label.trim() !== '' && baseUrlValid && modelIds.length > 0;

  useEffect(() => {
    if (inline || open !== false) return;
    setView('picker');
    setDirectory('root');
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
    setCustomProbe({ phase: 'idle' });
    probeSeq.current += 1;
  }, [open]);

  const q = query.trim().toLowerCase();
  const shownLabel = (row: (typeof PRESET_ROWS)[number]) =>
    row.group === 'subscription' ? t(row.label) : row.label;
  const offeredRows = PRESET_ROWS.filter(
    (row) => oauthSignIn || row.id === PROVIDER_CODEX_PRESET.id || !row.oauth,
  );
  const tileVendors =
    accounts?.vendors.filter((vendor) => !hasOwnPresetRow(vendor, offeredRows)) ?? [];
  const accountTiles = tileVendors
    .map((vendor) => {
      const { name, Mark } = VENDOR_MARKS[vendor];
      return {
        vendor,
        name,
        tileLabel: t('{vendor} 订阅', { vendor: name }),
        Mark,
      };
    })
    .filter(
      ({ vendor, name, tileLabel }) =>
        q === '' ||
        tileLabel.toLowerCase().includes(q) ||
        name.toLowerCase().includes(q) ||
        vendor.includes(q),
    );
  const foundRows = (found?.rows ?? []).filter(
    (row) => q === '' || row.label.toLowerCase().includes(q) || row.providerId.includes(q),
  );
  const rows = offeredRows.filter(
    (row) =>
      q === '' ||
      shownLabel(row).toLowerCase().includes(q) ||
      row.label.toLowerCase().includes(q) ||
      row.id.includes(q),
  );
  const renderPresetRow = (row: (typeof PRESET_ROWS)[number]) => (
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
    </Button>
  );

  const enterForm = (entry: { id: string; label: string } | null) => {
    const defaults = entry === null ? undefined : presetMetaOf(entry.id);
    setPreset(entry);
    setProviderId(entry?.id ?? '');
    setIdEdited(entry !== null);
    setLabel(entry?.label ?? '');
    setBaseUrl(defaults?.baseUrl ?? '');
    setApi(defaults?.api ?? 'openai-completions');
    setApiKey('');
    setAuthHeader(defaults?.authHeader ?? true);
    setCatalog([]);
    setModelIds([]);
    setConnectionOpen(false);
    setProbe({ phase: 'idle' });
    setCustomProbe({ phase: 'idle' });
    probeSeq.current += 1;
    setView('form');
  };

  const enterOllama = () => {
    setPreset(null);
    setProviderId('ollama');
    setIdEdited(true);
    setLabel('Ollama');
    setBaseUrl(OLLAMA_DEFAULT_BASE_URL);
    setApi('openai-completions');
    setApiKey('');
    setAuthHeader(false);
    setCatalog([]);
    setModelIds([]);
    setConnectionOpen(true);
    setProbe({ phase: 'idle' });
    setCustomProbe({ phase: 'idle' });
    probeSeq.current += 1;
    setDirectory('ollama');
    setView('form');
  };

  const backFromForm = () => {
    if (directory === 'ollama') {
      setDirectory('root');
    }
    setView('picker');
  };

  const backToDirectoryRoot = () => {
    setQuery('');
    setDirectory('root');
  };

  useEffect(() => {
    if (view !== 'form' || preset === null) return;
    const key = apiKey.trim();
    if (key === '' || baseUrlHasPlaceholder || !baseUrlValid) {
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
          const models = mergeProbeModels(answer.models, []);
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
  }, [
    apiKey,
    baseUrl,
    api,
    authHeader,
    view,
    preset,
    presetDefaults,
    baseUrlHasPlaceholder,
    baseUrlValid,
  ]);

  useEffect(() => {
    if (view !== 'form' || preset !== null || probeCall.current === undefined) return;
    const trimmedUrl = baseUrl.trim();
    if (trimmedUrl === '' || baseUrlHasPlaceholder) {
      setCustomProbe({ phase: 'idle' });
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(trimmedUrl);
    } catch {
      setCustomProbe({ phase: 'idle' });
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      setCustomProbe({ phase: 'idle' });
      return;
    }
    probeSeq.current += 1;
    const seq = probeSeq.current;
    const key = apiKey.trim();
    setCustomProbe({ phase: 'loading' });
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
          if (probeSeq.current !== seq) return;
          if (answer.status !== 'ok') {
            setCustomProbe({ phase: 'error' });
            return;
          }
          setCustomProbe({ phase: 'ok', count: answer.models.length });
          if (answer.models.length === 0) return;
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
        .catch(() => {
          if (probeSeq.current === seq) setCustomProbe({ phase: 'error' });
        });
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
          onClick: inline ? backFromForm : onClose,
        }}
      />
    ) : undefined;
  const detectedRows = accounts?.detected?.rows ?? [];
  const anySubscriptionSignedIn =
    showSignedIn && tileVendors.some((vendor) => accounts?.status(vendor) !== '');
  const offeredDetected = detectedRows.filter((row) => !skippedDetected.has(row.key));
  const tickedDetected = offeredDetected.filter(
    (row) => row.blocked === undefined && !untickedDetected.has(row.key),
  );
  const detectedBlock = offeredDetected.length > 0 && accounts?.detected !== undefined && (
    <fieldset data-testid="detected-subscriptions" className={PICKER_GROUP_CLS}>
      <legend className={PICKER_GROUP_HEAD_CLS}>{t('检测到的订阅')}</legend>
      <div className="grid grid-cols-[auto_auto_max-content_minmax(0,max-content)_minmax(0,max-content)_minmax(0,1fr)] gap-x-3">
        {offeredDetected.map((row) => {
          const { name, Mark } = VENDOR_MARKS[row.vendor];
          const ticked = row.blocked === undefined && !untickedDetected.has(row.key);
          return (
            <label
              key={row.key}
              data-testid="detected-subscription"
              data-vendor={row.vendor}
              className={cn(
                PICKER_ROW_CLS,
                'col-span-full grid grid-cols-subgrid items-center',
                row.blocked === undefined ? 'cursor-pointer' : 'text-content-secondary',
              )}
            >
              <Checkbox
                checked={ticked}
                disabled={row.blocked !== undefined || accounts.detected?.importing === true}
                onCheckedChange={(on) =>
                  setUntickedDetected((prev) => {
                    const next = new Set(prev);
                    if (on) next.delete(row.key);
                    else next.add(row.key);
                    return next;
                  })
                }
              />
              <span aria-hidden className={PICKER_TILE_CLS}>
                <Mark width={16} height={16} />
              </span>
              <span data-testid="detected-subscription-vendor" className="font-medium">
                {name}
              </span>
              <span
                data-testid="detected-subscription-identity"
                className="min-w-0 truncate text-content-secondary"
                title={row.identity}
              >
                {row.identity}
              </span>
              <HostLabel host={row.host} hosts={accounts.detected?.hosts ?? []} />
              {row.blocked !== undefined && (
                <span
                  className="min-w-0 truncate text-caption text-content-secondary"
                  title={row.blocked}
                >
                  {row.blocked}
                </span>
              )}
            </label>
          );
        })}
      </div>
      <div className="flex justify-end gap-2 px-2.5 pt-2">
        <Button
          variant="secondary"
          size="sm"
          data-testid="detected-subscriptions-skip"
          disabled={accounts.detected?.importing === true}
          onClick={() =>
            setSkippedDetected(new Set([...skippedDetected, ...offeredDetected.map((r) => r.key)]))
          }
        >
          {t('跳过')}
        </Button>
        <Button
          variant="primary"
          size="sm"
          data-testid="detected-subscriptions-import"
          disabled={tickedDetected.length === 0 || accounts.detected?.importing === true}
          onClick={() => {
            void accounts.detected
              ?.importRows(tickedDetected)
              .then(() =>
                setSkippedDetected(
                  new Set([...skippedDetected, ...offeredDetected.map((r) => r.key)]),
                ),
              );
          }}
        >
          {accounts.detected?.importing === true && <RingSpinner />}
          {accounts.detected?.importing === true ? t('导入中…') : t('导入')}
        </Button>
      </div>
    </fieldset>
  );
  const subscriptionDirRows = rows.filter(
    (row) => pickerSectionForGroup(row.group) === 'subscription',
  );
  const apiKeyDirRows = rows.filter((row) => pickerSectionForGroup(row.group) === 'vendor');
  const foundBlock = foundRows.length > 0 && found !== undefined && (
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
          <span className="min-w-0 truncate text-content-secondary">
            {row.source === 'opencode' ? t('来自 OpenCode') : t('来自 Pi')}
          </span>
          <span className="ml-auto flex flex-none items-center gap-1.5 text-ui text-content-secondary">
            {found.busy === row.providerId && <RingSpinner />}
            {found.busy === row.providerId ? t('导入中…') : row.update ? t('更新密钥') : t('导入')}
          </span>
        </Button>
      ))}
    </fieldset>
  );
  const renderAccountTileRow = ({ vendor, tileLabel, Mark }: (typeof accountTiles)[number]) => {
    const signedIn = accounts?.status(vendor) ?? '';
    const status =
      signedIn === '' && detectedRows.some((row) => row.vendor === vendor)
        ? t('已检测到登录')
        : signedIn;
    return (
      <Button
        key={vendor}
        variant="ghost"
        data-preset-id={`${vendor}-subscription`}
        className={PICKER_ROW_CLS}
        onClick={() => accounts?.onPick(vendor)}
      >
        <span aria-hidden className={PICKER_TILE_CLS}>
          <Mark width={16} height={16} />
        </span>
        <span className="min-w-0 truncate">{tileLabel}</span>
        {status !== '' && (
          <span
            data-testid="subscription-tile-status"
            className="ml-auto min-w-0 truncate text-caption text-content-secondary"
          >
            {status}
          </span>
        )}
      </Button>
    );
  };
  const directoryTitle = directory === 'subscription' ? t('订阅') : t('API key');
  const formTitle = directory === 'ollama' ? t('Ollama（本地自定义端点）') : t('添加服务商');
  const directoryCardCls =
    'h-auto min-h-18 w-full justify-start gap-3 rounded-(--radius-card) bg-group px-4 py-3 text-left font-normal whitespace-normal text-foreground hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)';
  const directoryIconCls =
    'flex size-9 flex-none items-center justify-center rounded-(--radius-control) bg-card text-foreground';
  const body =
    view === 'picker' && directory === 'root' ? (
      <div className="flex flex-col gap-3">
        {lead}
        {connectError != null && connectError !== '' && <FieldError>{connectError}</FieldError>}
        {foundBlock}
        <p className="m-0 text-ui text-content-secondary">{t('请选择接入方式')}</p>
        <div data-testid="first-run-provider-directories" className="flex flex-col gap-3">
          <Button
            variant="ghost"
            data-testid="first-run-dir-subscription"
            className={directoryCardCls}
            onClick={() => {
              setQuery('');
              setDirectory('subscription');
            }}
          >
            <span aria-hidden className={directoryIconCls}>
              <CreditCard className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="flex min-w-0 items-center gap-2">
                <span className="text-ui font-medium text-foreground">{t('订阅')}</span>
                {(anySubscriptionSignedIn || detectedRows.length > 0) && (
                  <span
                    data-testid="first-run-dir-subscription-status"
                    className="flex-none rounded-full bg-card px-2 py-0.5 text-caption text-content-secondary"
                  >
                    {anySubscriptionSignedIn ? t('已登录') : t('已检测到')}
                  </span>
                )}
              </span>
              <span className="text-ui text-content-secondary">
                {t('包月套餐：用登录或套餐密钥连接')}
              </span>
            </span>
            <ChevronRight aria-hidden className="size-4 flex-none text-content-secondary" />
          </Button>
          <Button
            variant="ghost"
            data-testid="first-run-dir-api-key"
            className={directoryCardCls}
            onClick={() => {
              setQuery('');
              setDirectory('api-key');
            }}
          >
            <span aria-hidden className={directoryIconCls}>
              <KeyRound className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui font-medium text-foreground">{t('API key')}</span>
              <span className="text-ui text-content-secondary">
                {t('模型厂商直连或第三方平台 API')}
              </span>
            </span>
            <ChevronRight aria-hidden className="size-4 flex-none text-content-secondary" />
          </Button>
          <Button
            variant="ghost"
            data-testid="first-run-dir-ollama"
            className={directoryCardCls}
            onClick={enterOllama}
          >
            <span aria-hidden className={directoryIconCls}>
              <Server className="size-4" />
            </span>
            <span className="flex min-w-0 flex-1 flex-col gap-0.5">
              <span className="text-ui font-medium text-foreground">{t('Ollama')}</span>
              <span className="text-ui text-content-secondary">
                {t('本地自定义端点，兼容 OpenAI 接口')}
              </span>
            </span>
            <ChevronRight aria-hidden className="size-4 flex-none text-content-secondary" />
          </Button>
        </div>
      </div>
    ) : view === 'picker' ? (
      <div className="flex flex-col gap-3">
        {inline && (
          <div className="flex items-center gap-1">
            <IconTooltip
              label={t('返回')}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid="first-run-dir-back"
                  className="-ml-2 flex-none text-content-secondary"
                  onClick={backToDirectoryRoot}
                />
              }
            >
              <ArrowLeft aria-hidden />
            </IconTooltip>
            <span className={DIALOG_TITLE_CLS}>{directoryTitle}</span>
          </div>
        )}
        <SearchField>
          <SearchInput
            aria-label={t('搜索服务商…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder={t('搜索服务商…')}
          />
        </SearchField>
        {connectError != null && connectError !== '' && <FieldError>{connectError}</FieldError>}
        <div data-testid={`first-run-dir-panel-${directory}`} className="flex flex-col">
          {directory === 'subscription' ? (
            <>
              {q === '' && detectedBlock}
              {accountTiles.map(renderAccountTileRow)}
              {subscriptionDirRows.map(renderPresetRow)}
              {accountTiles.length === 0 && subscriptionDirRows.length === 0 && (
                <p className="m-0 px-2.5 py-4 text-ui text-content-secondary">
                  {t('没有匹配的服务商')}
                </p>
              )}
            </>
          ) : (
            <>
              {apiKeyDirRows.map(renderPresetRow)}
              {apiKeyDirRows.length === 0 && (
                <p className="m-0 px-2.5 py-4 text-ui text-content-secondary">
                  {t('没有匹配的服务商')}
                </p>
              )}
              <Button
                variant="ghost"
                data-testid="provider-picker-custom"
                className={PICKER_ROW_CLS}
                onClick={() => enterForm(null)}
              >
                <span aria-hidden className={PICKER_TILE_CLS}>
                  <PlusSmall />
                </span>
                {t('自定义端点')}
              </Button>
            </>
          )}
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
                  data-testid="first-run-form-back"
                  className="-ml-2 flex-none text-content-secondary"
                  onClick={backFromForm}
                />
              }
            >
              <ArrowLeft aria-hidden />
            </IconTooltip>
            <span className={DIALOG_TITLE_CLS}>{formTitle}</span>
          </div>
        )}
        {preset?.id === PROVIDER_XAI_PRESET.id && (
          <Button
            type="button"
            variant="secondary"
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
        {showPresetBaseUrl && (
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
            {baseUrlInvalid && (
              <FieldError className="text-ui">
                {t('请输入有效的 http:// 或 https:// 地址')}
              </FieldError>
            )}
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
            className="flex min-h-5 items-center text-ui text-content-secondary"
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
              <FieldError className="text-ui [overflow-wrap:anywhere]">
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
                {baseUrlInvalid && (
                  <FieldError className="text-ui">
                    {t('请输入有效的 http:// 或 https:// 地址')}
                  </FieldError>
                )}
              </FormField>
              <FormField label={t('API 协议')} htmlFor="dlg-provider-api">
                <Select
                  value={api}
                  onValueChange={(next) => {
                    if (next !== null) setApi(next as ProviderApi);
                  }}
                >
                  <SelectTrigger id="dlg-provider-api">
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
              {directory === 'ollama' && (
                <div
                  data-testid="custom-probe-status"
                  data-phase={customProbe.phase}
                  className="flex min-h-5 items-center text-ui text-content-secondary"
                >
                  {customProbe.phase === 'loading' && (
                    <span className="inline-flex items-center gap-1.5">
                      <RingSpinner className="size-3.5" />
                      {t('正在检测本地端点模型…')}
                    </span>
                  )}
                  {customProbe.phase === 'ok' && (
                    <span>{t('已读取 {n} 个模型', { n: customProbe.count })}</span>
                  )}
                  {customProbe.phase === 'error' && (
                    <span>{t('未连接到该端点，可先启动服务或手动添加模型。')}</span>
                  )}
                </div>
              )}
            </Field>
          </>
        )}
      </FormStack>
    );
  if (inline) {
    return (
      <section
        data-testid={testId}
        aria-label={
          signIn?.title ??
          (view === 'picker' && directory === 'root' ? t('请选择接入方式') : t('添加服务商'))
        }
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
      onBack={
        signIn !== null
          ? undefined
          : view === 'form'
            ? backFromForm
            : directory === 'root'
              ? undefined
              : backToDirectoryRoot
      }
      size={signIn !== null ? 's' : 'l'}
      footer={signIn?.footer ?? footer}
    >
      {signIn?.body ?? body}
    </DialogShell>
  );
}
