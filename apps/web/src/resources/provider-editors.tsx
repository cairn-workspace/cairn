import {
  currentQuotaWindows,
  distinctAccountName,
  isValidProviderBaseUrl,
  type MachineAccountUsageWindow,
  normalizeModelDisplayName,
  PROVIDER_CODEX_PRESET,
  PROVIDER_OAUTH_PRESET_IDS,
  PROVIDER_PRESET_IDS,
  type ProviderApi,
  type ProviderFailure,
  type ProviderModel,
  type ProviderRecord,
  type ProviderTestResult,
  type SubscriptionQuotaBalance,
  type SubscriptionQuotaWindow,
  type UpstreamModelsResult,
} from '@cairn/shared';
import { cn } from 'cn';
import { Download, MoreHorizontal, Play } from 'lucide-react';
import { type ReactNode, useEffect, useRef, useState } from 'react';
import { useLiveData } from '../api/provider.js';
import { keepNewerProvider } from '../api/provider-freshness.js';
import { useSubscriptionQuota } from '../api/subscription-quota.js';
import { relativeTime } from '../board/rel-time.js';
import { UsageWindowGrid } from '../components/accounts/account-usage.js';
import { FORM_CONTROL_CLS, FormActions, FormField } from '../components/form-layout.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { withCodeSpans } from '../components/notice-banner.js';
import { ProviderDetailFrame } from '../components/providers/provider-detail-frame.js';
import {
  type ProviderTone,
  SignInAgainButton,
  SortableGrip,
  type SortableItemBind,
  SortableList,
  TONE_DOT,
} from '../components/providers/provider-panel.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { FieldError } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent } from '../components/ui/popover.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Separator } from '../components/ui/separator.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { isSubscriptionProvider, providerMark } from './listed-providers.js';
import { ownerTypedBaseUrl } from './provider-base-url.js';
import {
  dropModelCheck,
  failureOf,
  type ModelCheck,
  type ModelChecks,
  recordModelResult,
  retireModelChecks,
  selectVisibleChecks,
  startModelChecks,
} from './provider-check-state.js';
import { UpstreamModelPicker } from './upstream-model-picker.js';

const PROTOCOL_LABELS: Record<ProviderApi, string> = {
  'anthropic-messages': 'Anthropic Messages',
  'openai-completions': 'OpenAI Chat Completions',
  'openai-responses': 'OpenAI Responses',
};

const SIGN_IN_SUBSCRIPTION_IDS: readonly string[] = [PROVIDER_CODEX_PRESET.id];

const isOAuthPreset = (providerId: string) =>
  (PROVIDER_OAUTH_PRESET_IDS as readonly string[]).includes(providerId);

const isCustomEndpoint = (record: Pick<ProviderRecord, 'providerId'>) =>
  !(PROVIDER_PRESET_IDS as readonly string[]).includes(record.providerId);

export function providerStatusParts(record: ProviderRecord): string[] {
  const account = distinctAccountName(record.label, record.accountName);
  const kind = isOAuthPreset(record.providerId)
    ? ['已在服务器上登录']
    : isSubscriptionProvider(record)
      ? ['API key 保存在服务器上']
      : isCustomEndpoint(record)
        ? ['自定义端点']
        : ['API key'];
  return account === null ? kind : [account, ...kind];
}

export function ApiKeyRow({
  testId,
  name,
  grip,
  bind,
  menu,
  detail,
  onOpen,
}: {
  testId: string;
  name: string;
  grip: ReactNode;
  bind: SortableItemBind;
  menu: ReactNode;
  detail: ReactNode;
  onOpen?: () => void;
}) {
  return (
    <div
      ref={bind.rowRef}
      style={bind.style}
      {...bind.rowListeners}
      data-testid={testId}
      data-dragging={bind.dragging ? 'true' : undefined}
      className={cn(
        'group/row relative flex min-h-12 min-w-0 items-start gap-1.5 rounded-(--radius-control) py-1.5 pr-1 pl-0.5',
        bind.dragging
          ? 'z-10 cursor-grabbing bg-popover shadow-(--popover-edge)'
          : onOpen !== undefined && 'hover:bg-sidebar-hover',
      )}
    >
      {grip}
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <div className="flex min-h-5 min-w-0 items-center justify-between gap-2">
          <button
            type="button"
            ref={bind.activatorRef}
            {...bind.activatorProps}
            onClick={onOpen}
            className={cn(
              'min-w-0 truncate text-left text-ui font-medium text-foreground outline-none',
              onOpen === undefined
                ? 'cursor-grab'
                : 'cursor-pointer after:absolute after:inset-0 after:rounded-(--radius-control)',
            )}
          >
            {name}
          </button>
          <span className="relative -my-1 flex flex-none items-center">{menu}</span>
        </div>
        <div className="relative flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1">{detail}</div>
      </div>
    </div>
  );
}

function quotaUsageWindows(
  windows: readonly SubscriptionQuotaWindow[],
): MachineAccountUsageWindow[] {
  return windows.map((window) => ({
    id: window.name,
    name: window.name,
    usedPercent: Math.round(window.utilization * 100),
    ...(window.resetsAt === null ? {} : { resetsAt: new Date(window.resetsAt).toISOString() }),
  }));
}

function KeyQuota({ record }: { record: ProviderRecord }) {
  const { live, teamId } = useLiveData();
  return live && teamId !== undefined ? <LiveKeyQuota teamId={teamId} record={record} /> : null;
}

function LiveKeyQuota({ teamId, record }: { teamId: string; record: ProviderRecord }) {
  const query = useSubscriptionQuota(teamId, record.providerId, record.id, record.updatedAt);
  return (
    <KeyQuotaReading windows={query.data?.windows ?? NO_WINDOWS} balances={query.data?.balances} />
  );
}

const NO_WINDOWS: readonly SubscriptionQuotaWindow[] = [];
const DAY_MS = 86_400_000;
const LONGEST_TIMEOUT_MS = 2_147_483_647;

function useOpenQuotaWindows(windows: readonly SubscriptionQuotaWindow[]) {
  const [at, setAt] = useState(() => Date.now());
  const open = currentQuotaWindows(windows, at);
  const next = Math.min(...open.map((window) => window.resetsAt ?? window.observedAt + DAY_MS));
  useEffect(() => {
    if (next === Infinity) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const wake = () => {
      const left = next - Date.now();
      if (left <= 0) setAt(Date.now());
      else timer = setTimeout(wake, Math.min(LONGEST_TIMEOUT_MS, left));
    };
    wake();
    return () => clearTimeout(timer);
  }, [next]);
  return open;
}

export function KeyQuotaReading({
  windows,
  balances = [],
}: {
  windows: readonly SubscriptionQuotaWindow[];
  balances?: readonly SubscriptionQuotaBalance[] | undefined;
}) {
  const { t } = useI18n();
  const open = useOpenQuotaWindows(windows);
  if (open.length > 0)
    return (
      <span data-testid="provider-key-quota" className="relative ml-auto flex max-w-full flex-none">
        <UsageWindowGrid
          windows={quotaUsageWindows(open)}
          updatedAt={Math.max(...open.map((window) => window.observedAt))}
        />
      </span>
    );
  if (balances.length === 0) return null;
  return (
    <span
      data-testid="provider-key-balance"
      className="ml-auto flex-none text-caption text-content-secondary tabular-nums"
    >
      {balances.map((balance) => `${t('余额')} ${formatBalance(balance)}`).join(' · ')}
    </span>
  );
}

function formatBalance(balance: SubscriptionQuotaBalance): string {
  try {
    return new Intl.NumberFormat('zh-CN', {
      style: 'currency',
      currency: balance.currency,
      maximumFractionDigits: 2,
    }).format(balance.total);
  } catch {
    return `${balance.total.toFixed(2)} ${balance.currency}`;
  }
}

export function CommitInput({
  label,
  value,
  onCommit,
  validate,
  className,
}: {
  label: string;
  value: string;
  onCommit?: (next: string) => unknown;
  validate?: (next: string) => string | null;
  className?: string;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  const commit = () => {
    if (cancelledRef.current) {
      cancelledRef.current = false;
      return;
    }
    if (draft === null) return;
    const next = draft.trim();
    if (next === '' || next === value) {
      setDraft(null);
      setError(null);
      return;
    }
    const invalid = validate?.(next) ?? null;
    if (invalid !== null) {
      setError(invalid);
      return;
    }
    setError(null);
    Promise.resolve(onCommit?.(next)).then(
      (ok) => {
        if (ok !== false) setDraft(null);
      },
      () => {},
    );
  };
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <Input
        aria-label={label}
        aria-invalid={error !== null || undefined}
        className={cn(FORM_CONTROL_CLS, 'w-full sm:w-64', className)}
        value={draft ?? value}
        onFocus={() => {
          cancelledRef.current = false;
        }}
        onChange={(event) => {
          cancelledRef.current = false;
          setDraft(event.target.value);
          if (error !== null) setError(null);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') {
            cancelledRef.current = false;
            commit();
          }
          if (event.key === 'Escape' && (draft !== null || error !== null)) {
            event.preventDefault();
            event.stopPropagation();
            cancelledRef.current = true;
            setDraft(null);
            setError(null);
          }
        }}
      />
      {error !== null && <FieldError className="text-ui">{error}</FieldError>}
    </div>
  );
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-ui text-content-secondary">{label}</span>
      {children}
    </div>
  );
}

export interface ProviderEditActions {
  patch?: (
    body: Partial<Pick<ProviderRecord, 'label' | 'baseUrl' | 'models'>> & {
      apiKey?: string;
    },
  ) => Promise<ProviderRecord>;
  latest?: () => ProviderRecord | undefined;
  test?: (model: string) => Promise<ProviderTestResult>;
  listUpstream?: () => Promise<UpstreamModelsResult>;
  onSignInAgain?: () => void;
  signingInAgain?: boolean;
  remove?: () => Promise<unknown>;
  removing?: boolean;
}

export const FAILURE_SHORT: Record<ProviderFailure, string> = {
  auth: 'API key 无效',
  'not-found': '模型不存在',
  'rate-limit': '限流',
  timeout: '超时',
  upstream: '上游出错',
  invalid: '响应异常',
  network: '无法连接',
  'no-model': '没有模型',
  tools: 'MCP 工具没有加载',
};

export const FAILURE_SENTENCE: Record<ProviderFailure, string> = {
  auth: 'API key 无效或没有这个模型的权限',
  'not-found': '上游没有这个模型',
  'rate-limit': '上游限流了，稍后再测',
  timeout: '10 秒内未响应',
  upstream: '上游返回了错误',
  invalid: '上游返回的内容不像模型回复',
  network: '无法连接上游，请检查地址',
  'no-model': '没有可测的模型',
  tools: 'Coordinator 用它时 MCP 工具没有加载',
};

const TEST_CONCURRENCY = 3;

const UNFINISHED_SENTENCE = '测试未能完成，请重试';

export interface CheckFact {
  label: string;
  value: string;
  code?: boolean;
}

export function CheckResultPopover({
  anchor,
  open,
  onClose,
  tone,
  sentence,
  detail,
  testId,
  detailTestId,
  phase,
  side = 'bottom',
}: {
  anchor: Element | null;
  open: boolean;
  onClose: () => void;
  tone: Extract<ProviderTone, 'ok' | 'fail' | 'off'> | 'checking';
  sentence: ReactNode;
  detail: readonly CheckFact[] | null;
  testId: string;
  detailTestId?: string;
  phase?: string;
  side?: 'top' | 'bottom';
}) {
  if (anchor === null) return null;
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <PopoverContent
        anchor={anchor}
        align="end"
        side={side}
        sideOffset={8}
        initialFocus={false}
        finalFocus={false}
        collisionPadding={12}
        data-testid={testId}
        data-phase={
          phase ?? (tone === 'checking' ? 'checking' : tone === 'ok' ? 'passed' : 'failed')
        }
        className="w-96 max-w-[calc(100vw-24px)] gap-2 p-3"
      >
        <div key={`${tone}:${phase ?? ''}`} role="status" className="text-swap flex flex-col gap-2">
          <span
            className={cn(
              'flex items-start gap-1.5 text-ui font-medium',
              tone === 'fail' ? 'text-destructive' : 'text-foreground',
            )}
          >
            {tone === 'checking' ? (
              <RingSpinner aria-hidden className="mt-0.5 size-4 flex-none text-content-secondary" />
            ) : (
              <span
                aria-hidden
                className={cn('mt-2 size-1.5 flex-none rounded-full', TONE_DOT[tone])}
              />
            )}
            <span>{sentence}</span>
          </span>
          {detail !== null && detail.length > 0 && (
            <>
              <Separator />
              <dl
                data-testid={detailTestId}
                className="m-0 grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 pt-0.5 text-ui"
              >
                {detail.map((fact) => (
                  <div key={`${fact.label}/${fact.value}`} className="contents">
                    <dt
                      className={cn(
                        'text-content-secondary',
                        fact.code === true && 'font-mono text-caption leading-5',
                      )}
                    >
                      {fact.label}
                    </dt>
                    <dd
                      className={cn(
                        'm-0 text-foreground tabular-nums [overflow-wrap:anywhere]',
                        fact.code === true && 'font-mono text-caption leading-5',
                      )}
                    >
                      {fact.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

interface ModelReport {
  ids: readonly string[];
  anchor: Element | null;
  open: boolean;
}

interface ModelTestState {
  fingerprint: string | undefined;
  checks: ModelChecks;
  report: ModelReport | null;
}

export function useModelTests(
  test: ((model: string) => Promise<ProviderTestResult>) | undefined,
  concurrency: number,
  configuration?: { fingerprint: string | undefined },
) {
  const currentFingerprint = configuration?.fingerprint;
  const [{ fingerprint, checks, report }, setState] = useState<ModelTestState>({
    fingerprint: currentFingerprint,
    checks: new Map(),
    report: null,
  });
  if (fingerprint !== currentFingerprint) {
    const remaining = retireModelChecks(checks, fingerprint);
    setState({
      fingerprint: currentFingerprint,
      checks: remaining,
      report:
        remaining === checks ||
        report?.ids.some((id) =>
          [...remaining.values()].some((models) => Object.hasOwn(models, id)),
        )
          ? report
          : null,
    });
  }
  const resetEpoch = useRef(0);
  const reset = () => {
    resetEpoch.current += 1;
    setState({ fingerprint: currentFingerprint, checks: new Map(), report: null });
  };
  const run = async (
    ids: readonly string[],
    anchor: Element | null,
    testModels = test,
    configurationFingerprint = configuration?.fingerprint,
  ) => {
    if (testModels === undefined || ids.length === 0) return;
    const started = resetEpoch.current;
    const pending = { phase: 'running' } as const;
    setState((prev) => ({
      ...prev,
      report: { ids, anchor, open: true },
      checks: startModelChecks(
        prev.checks,
        configurationFingerprint,
        Object.fromEntries(ids.map((id) => [id, pending])),
      ),
    }));
    const queue = [...ids];
    const worker = async () => {
      for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
        const model = id;
        const outcome: Exclude<ModelCheck, { phase: 'running' }> = await testModels(model).then(
          (result) => ({ phase: 'done', result, at: Date.now() }),
          () => ({ phase: 'unavailable', at: Date.now() }),
        );
        if (resetEpoch.current === started) {
          setState((prev) => ({
            ...prev,
            checks: recordModelResult(
              prev.checks,
              configurationFingerprint,
              model,
              pending,
              outcome,
              configuration !== undefined,
            ),
          }));
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  };
  const drop = (id: string) => {
    setState((prev) => ({
      ...prev,
      checks: dropModelCheck(prev.checks, id),
      report: prev.report?.ids.includes(id) ? null : prev.report,
    }));
  };
  const close = () =>
    setState((prev) =>
      prev.report === null ? prev : { ...prev, report: { ...prev.report, open: false } },
    );
  const visible = selectVisibleChecks(checks, currentFingerprint);
  const visibleReport =
    report?.ids.some((id) => Object.hasOwn(visible, id)) === true ? report : null;
  return { checks: visible, report: visibleReport, run, reset, drop, close };
}

function modelRowName(model: Pick<ProviderModel, 'id' | 'name'>): string {
  const name = model.name.trim();
  return name === '' || name === model.id ? model.id : normalizeModelDisplayName(model.id, name);
}

export function ModelTestReport({
  report,
  checks,
  failureSentence,
  failureShort = FAILURE_SHORT,
  label,
  onClose,
}: {
  report: ModelReport | null;
  checks: Record<string, ModelCheck>;
  failureSentence: Record<ProviderFailure, string>;
  failureShort?: Record<ProviderFailure, string>;
  label?: (id: string) => string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const nameOf = label ?? ((id: string) => id);
  if (report === null) return null;
  const pending = report.ids.filter((id) => checks[id]?.phase === 'running').length;
  if (pending > 0) {
    return (
      <CheckResultPopover
        anchor={report.anchor}
        open={report.open}
        onClose={onClose}
        tone="checking"
        sentence={
          report.ids.length === 1
            ? t('正在测试 {id}…', { id: nameOf(report.ids[0] ?? '') })
            : t('正在测试 {done}/{n} 个模型…', {
                done: report.ids.length - pending,
                n: report.ids.length,
              })
        }
        detail={null}
        testId="model-test-result"
      />
    );
  }
  const done = report.ids.flatMap((id) => {
    const check = checks[id];
    return check === undefined || check.phase === 'running' ? [] : [{ id, check }];
  });
  if (done.length === 0) return null;
  const failures = done.flatMap(({ id, check }) => {
    const failure = failureOf(check);
    return failure === null ? [] : [{ id, failure }];
  });
  const reasonOf = (failure: ProviderFailure | 'unavailable') =>
    t(failure === 'unavailable' ? UNFINISHED_SENTENCE : failureSentence[failure]).replace(
      /[。.]$/,
      '',
    );
  const kinds = new Set(failures.map(({ failure }) => failure));
  const [first] = failures;
  const sentence =
    first === undefined
      ? done.length === 1
        ? t('{id} 回复了，能用。', { id: nameOf(done[0]?.id ?? '') })
        : t('{n} 个模型都回复了，能用。', { n: done.length })
      : done.length === 1
        ? t('{id} 未能连接：{reason}。', {
            id: nameOf(first.id),
            reason: reasonOf(first.failure),
          })
        : kinds.size === 1
          ? t('{failed}/{n} 个模型未能连接：{reason}。', {
              failed: failures.length,
              n: done.length,
              reason: reasonOf(first.failure),
            })
          : t('{failed}/{n} 个模型未能连接，按每行的原因处理后重新测试。', {
              failed: failures.length,
              n: done.length,
            });
  const now = Date.now();
  const detail = done.map(({ id, check }): CheckFact => {
    const failure = failureOf(check);
    const outcome =
      failure === null
        ? `${t('通过')} · ${check.phase === 'done' ? (check.result.latencyMs ?? 0) : 0} ms`
        : failure === 'unavailable'
          ? t('测试未完成')
          : t('未通过 · {reason}', { reason: t(failureShort[failure]) });
    return {
      label: nameOf(id),
      value: `${outcome} · ${relativeTime(check.at, now, t)}`,
      code: nameOf(id) === id,
    };
  });
  return (
    <CheckResultPopover
      anchor={report.anchor}
      open={report.open}
      onClose={onClose}
      tone={first === undefined ? 'ok' : 'fail'}
      phase={first === undefined ? 'passed' : 'failed'}
      sentence={withCodeSpans(sentence)}
      detail={detail}
      testId="model-test-result"
      detailTestId="model-test-detail"
    />
  );
}

export function ProviderMoreActionsMenu({
  onReplaceCredential,
  credentialAriaLabel,
  onRemove,
}: {
  onReplaceCredential?: ((next: string) => unknown) | undefined;
  credentialAriaLabel?: string;
  onRemove: () => void;
}) {
  const { t } = useI18n();
  const [replacing, setReplacing] = useState(false);
  const [draft, setDraft] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = () => {
    const next = draft.trim();
    if (next === '' || onReplaceCredential === undefined || saving) return;
    setSaving(true);
    Promise.resolve(onReplaceCredential(next))
      .then(
        (ok) => {
          if (ok !== false) {
            setReplacing(false);
            setDraft('');
          }
        },
        () => {},
      )
      .finally(() => setSaving(false));
  };

  const closeReplace = () => {
    if (saving) return;
    setReplacing(false);
    setDraft('');
  };

  return (
    <>
      <DropdownMenu>
        <IconTooltip
          label={t('更多操作')}
          trigger={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid="provider-more-actions"
                  aria-label={t('更多操作')}
                  className="relative text-content-secondary pointer-coarse:size-11"
                />
              }
            />
          }
        >
          <MoreHorizontal aria-hidden className="size-4" />
        </IconTooltip>
        <KeyedMenuContent align="end">
          {onReplaceCredential !== undefined && (
            <>
              <KeyedMenuItem
                shortcut="R"
                data-testid="key-replace-button"
                onClick={() => {
                  setDraft('');
                  setReplacing(true);
                }}
              >
                {t('更换凭据')}
              </KeyedMenuItem>
              <DropdownMenuSeparator />
            </>
          )}
          <KeyedMenuItem shortcut="D" variant="destructive" onClick={onRemove}>
            {t('移除')}
          </KeyedMenuItem>
        </KeyedMenuContent>
      </DropdownMenu>
      {replacing && (
        <DialogShell
          title={t('更换凭据')}
          size="s"
          open={replacing}
          busy={saving}
          onClose={closeReplace}
          footer={
            <FormActions
              className="pt-0"
              secondary={{ label: t('取消'), onClick: closeReplace, disabled: saving }}
              primary={{
                label: saving ? t('保存中…') : t('保存'),
                testId: 'key-replace-save',
                disabled: draft.trim() === '' || saving,
                onClick: submit,
              }}
            />
          }
        >
          <FormField label={credentialAriaLabel ?? t('新的 API key')} htmlFor="key-replace-input">
            <Input
              id="key-replace-input"
              data-testid="key-replace-input"
              type="password"
              autoComplete="off"
              spellCheck={false}
              autoFocus
              disabled={saving}
              placeholder={t('粘贴服务商后台生成的 key')}
              className={cn(FORM_CONTROL_CLS, 'w-full')}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === 'Enter' && draft.trim() !== '') submit();
              }}
            />
          </FormField>
        </DialogShell>
      )}
    </>
  );
}

function modelsEndpoint(record: ProviderRecord): string {
  if (record.providerId === PROVIDER_CODEX_PRESET.id)
    return `GET ${PROVIDER_CODEX_PRESET.modelsUrl}`;
  const root = record.baseUrl.replace(/(?<!\/)\/+$/, '');
  return `GET ${/\/v\d+$/.test(root) ? `${root}/models` : `${root}/v1/models`}`;
}

export interface ModelListRecord {
  readonly models: readonly ProviderModel[];
  readonly updatedAt: number;
  readonly configurationFingerprint?: string | undefined;
}

export interface ModelListActions<Saved extends ModelListRecord> {
  readonly patchModels?: (models: ProviderModel[]) => Promise<Saved>;
  readonly latest?: () => Saved | undefined;
  readonly test?: (model: string) => Promise<ProviderTestResult>;
  readonly listUpstream?: () => Promise<UpstreamModelsResult>;
}

export function useModelListSection<Saved extends ModelListRecord>({
  record,
  deadModels,
  actions,
  pickerEndpoint,
  subscription,
  markProvider,
  failureSentence = FAILURE_SENTENCE,
}: {
  record: Saved;
  deadModels: ReadonlySet<string>;
  actions: ModelListActions<Saved>;
  pickerEndpoint: () => string;
  subscription: boolean;
  markProvider?: string;
  failureSentence?: Record<ProviderFailure, string>;
}) {
  const { t } = useI18n();
  const [picker, setPicker] = useState<{ opener?: HTMLButtonElement } | null>(null);
  const [models, setModels] = useState(record.models);
  const [savedModels, setSavedModels] = useState(record.models);
  const [savingModels, setSavingModels] = useState(false);
  const modelEdits = useRef<{
    saved: Saved | null;
    pending: number;
    tail: Promise<void>;
  }>({ saved: null, pending: 0, tail: Promise.resolve() });
  const newest = useRef(record);
  const cached = keepNewerProvider(newest.current, record);
  newest.current =
    modelEdits.current.saved === null
      ? cached
      : keepNewerProvider(cached, modelEdits.current.saved);
  const test = actions.test;
  const fingerprint = newest.current.configurationFingerprint;
  const tests = useModelTests(test, TEST_CONCURRENCY, { fingerprint });
  const { checks } = tests;
  const testAllRef = useRef<HTMLButtonElement>(null);
  if (savedModels !== newest.current.models) {
    setSavedModels(newest.current.models);
    if (!savingModels) setModels(newest.current.models);
  }
  const saveModels = (
    edit: (saved: readonly ProviderModel[]) => ProviderModel[],
  ): Promise<Saved | undefined> => {
    const patch = actions.patchModels;
    if (patch === undefined) return Promise.resolve(undefined);
    const queue = modelEdits.current;
    queue.pending += 1;
    setSavingModels(true);
    const pending = queue.tail.then(async () => {
      const freshest = () =>
        keepNewerProvider(actions.latest?.() ?? newest.current, newest.current);
      const base = freshest();
      const next = edit(base.models);
      setModels(next);
      try {
        const response = await patch(next);
        const saved = keepNewerProvider(freshest(), response);
        newest.current = saved;
        queue.saved = saved;
        setModels(saved.models);
        return saved;
      } catch {
        setModels(newest.current.models);
        return undefined;
      } finally {
        queue.pending -= 1;
        setSavingModels(queue.pending > 0);
      }
    });
    queue.tail = pending.then(() => undefined);
    return pending;
  };
  const removeModel = (id: string) => {
    void saveModels((saved) => saved.filter((model) => model.id !== id));
    tests.drop(id);
  };
  const ids = models.map((m) => m.id);
  const running = ids.filter((id) => checks[id]?.phase === 'running').length;
  const retired = models.filter((model) => deadModels.has(model.id)).length;
  const summary =
    ids.length === 0
      ? null
      : [
          t('{n} 个', { n: ids.length }),
          ...(retired === 0 ? [] : [`${t('已下架')} · ${t('{n} 个模型', { n: retired })}`]),
        ].join(' · ');
  const nameById = new Map(models.map((model) => [model.id, modelRowName(model)]));
  const section = {
    rows: models.map((model) => ({
      id: model.id,
      label: nameById.get(model.id) ?? model.id,
      ...(markProvider === undefined ? {} : { provider: markProvider }),
      dead: deadModels.has(model.id),
      check: checks[model.id],
      busy: savingModels,
      ...(test === undefined
        ? {}
        : { onTest: (anchor: Element) => void tests.run([model.id], anchor) }),
      ...(actions.patchModels === undefined ? {} : { onRemove: () => removeModel(model.id) }),
    })),
    summary,
    empty: t('尚未选择模型。从上游获取模型清单后勾选。'),
    actions:
      actions.listUpstream === undefined && test === undefined ? undefined : (
        <>
          {actions.listUpstream !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              data-testid="provider-pick-upstream"
              onClick={(event) => setPicker({ opener: event.currentTarget })}
            >
              <Download aria-hidden />
              {t('从上游选择')}
            </Button>
          )}
          {test !== undefined && (
            <Button
              variant="secondary"
              size="sm"
              ref={testAllRef}
              data-testid="provider-test-all"
              className="min-w-24"
              disabled={running > 0 || ids.length === 0}
              onClick={() => void tests.run(ids, testAllRef.current)}
            >
              <Play aria-hidden />
              {t('全部测试')}
            </Button>
          )}
        </>
      ),
    after: (
      <ModelTestReport
        report={tests.report}
        checks={checks}
        label={(id) => nameById.get(id) ?? id}
        failureSentence={failureSentence}
        onClose={tests.close}
      />
    ),
  };
  const pickerDialog = actions.listUpstream !== undefined && picker !== null && (
    <UpstreamModelPicker
      endpoint={pickerEndpoint()}
      subscription={subscription}
      selected={ids}
      load={actions.listUpstream}
      {...(picker.opener === undefined ? {} : { opener: picker.opener })}
      onClose={() => setPicker(null)}
      onSave={(next, catalog, base) => {
        setPicker(null);
        const baseIds = new Set(base);
        const picked = new Set(next);
        const added = next.filter((id) => !baseIds.has(id));
        void saveModels((saved) => {
          const byId = new Map(saved.map((model) => [model.id, model]));
          const nextModels = next.flatMap((id) => {
            const existing = byId.get(id);
            if (existing !== undefined) {
              return [{ ...existing, id, name: catalog.get(id)?.name ?? existing.name }];
            }
            if (baseIds.has(id)) return [];
            return [{ id, name: catalog.get(id)?.name ?? id }];
          });
          const external = saved.filter((model) => !baseIds.has(model.id) && !picked.has(model.id));
          if (external.length === 0) return nextModels;
          const lastSavedIndex = nextModels.findLastIndex((model) => byId.has(model.id));
          return [
            ...nextModels.slice(0, lastSavedIndex + 1),
            ...external,
            ...nextModels.slice(lastSavedIndex + 1),
          ];
        }).then((saved) => {
          if (saved !== undefined && test !== undefined)
            void tests.run(added, testAllRef.current, test, saved.configurationFingerprint);
        });
      }}
    />
  );
  return { section, pickerDialog, resetTests: tests.reset };
}

export function TeamProviderEditor({
  record,
  deadModels,
  attention,
  actions,
}: {
  record: ProviderRecord;
  deadModels: ReadonlySet<string>;
  attention?: string | undefined;
  actions: ProviderEditActions;
}) {
  const { t } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const patch = actions.patch;
  const modelList = useModelListSection({
    record,
    deadModels,
    pickerEndpoint: () => modelsEndpoint(record),
    subscription: SIGN_IN_SUBSCRIPTION_IDS.includes(record.providerId),
    actions: {
      ...(patch === undefined ? {} : { patchModels: (models) => patch({ models }) }),
      ...(actions.latest === undefined ? {} : { latest: actions.latest }),
      ...(actions.test === undefined ? {} : { test: actions.test }),
      ...(actions.listUpstream === undefined ? {} : { listUpstream: actions.listUpstream }),
    },
  });
  const oauth = isOAuthPreset(record.providerId);
  const fire = (body: Parameters<NonNullable<ProviderEditActions['patch']>>[0]) => {
    const reconnect = body.baseUrl !== undefined || body.apiKey !== undefined;
    const req = actions.patch?.(body);
    if (req === undefined) return undefined;
    return req.then(
      (saved) => {
        if (reconnect && saved.configurationFingerprint === undefined) modelList.resetTests();
        return true;
      },
      () => false,
    );
  };
  const status = providerStatusParts(record).map((part) => t(part));
  const keyName =
    distinctAccountName(record.label, record.accountName) ?? (oauth ? t('已登录') : 'API key');
  return (
    <ProviderDetailFrame
      kind="key"
      head={{
        Mark: providerMark(record),
        name: record.label,
        status,
        attention,
        ...(actions.patch === undefined ? {} : { onRename: (label: string) => fire({ label }) }),
        ...(actions.onSignInAgain === undefined
          ? {}
          : {
              aside: (
                <SignInAgainButton
                  onClick={actions.onSignInAgain}
                  pending={actions.signingInAgain === true}
                  testId="provider-sign-in-again"
                />
              ),
            }),
      }}
      connection={{
        title: t('账号'),
        body: (
          <div className="flex min-w-0 flex-col gap-1">
            <SortableList
              items={[record]}
              getId={(item) => item.id}
              getName={() => keyName}
              onReorder={() => undefined}
              className="@container flex flex-col gap-0.5"
              renderItem={(_, bind) => (
                <ApiKeyRow
                  testId="provider-key-row"
                  name={keyName}
                  grip={<SortableGrip dragging={bind.dragging} testId="account-drag-grip" />}
                  bind={bind}
                  menu={
                    <ProviderMoreActionsMenu
                      onReplaceCredential={
                        oauth || actions.patch === undefined
                          ? undefined
                          : (apiKey) => fire({ apiKey })
                      }
                      credentialAriaLabel={t('新的 API key')}
                      onRemove={() => setConfirming(true)}
                    />
                  }
                  detail={<KeyQuota record={record} />}
                />
              )}
            />
            {ownerTypedBaseUrl(record) && (
              <div data-testid="provider-endpoint" className="flex flex-col gap-3 pt-2 pr-1 pl-5">
                <div className="flex items-center justify-between gap-3">
                  <span className="text-ui text-content-secondary">{t('协议')}</span>
                  <span
                    data-testid="provider-protocol"
                    className="min-w-0 truncate text-ui text-foreground"
                  >
                    {PROTOCOL_LABELS[record.api]}
                  </span>
                </div>
                <Field label={t('地址')}>
                  <CommitInput
                    key={`base:${record.baseUrl}`}
                    label={t('地址')}
                    value={record.baseUrl}
                    className="w-full font-mono sm:w-full"
                    validate={(next) =>
                      isValidProviderBaseUrl(next)
                        ? null
                        : t('请输入有效的 http:// 或 https:// 地址')
                    }
                    onCommit={(baseUrl) => fire({ baseUrl })}
                  />
                </Field>
              </div>
            )}
          </div>
        ),
      }}
      models={modelList.section}
    >
      {modelList.pickerDialog}
      <DeleteConfirm
        title={t('移除服务商？')}
        name={record.label}
        consequence={t('移除后，用到它的模型和路由不再可用。')}
        confirmLabel={t('移除')}
        ariaLabel={t('移除服务商')}
        open={confirming}
        busy={actions.removing === true}
        onClose={() => {
          if (!actions.removing) setConfirming(false);
        }}
        onConfirm={() => {
          if (actions.removing) return;
          void Promise.resolve(actions.remove?.()).finally(() => setConfirming(false));
        }}
      />
    </ProviderDetailFrame>
  );
}
