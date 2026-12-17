import {
  type CreateMcpConnectorBody,
  extractRelayedCallbackQuery,
  type McpCatalogEntry,
  type McpConnectorRecord,
  type McpConnectorUrlIssue,
  type McpOAuthRelayCallbackInfo,
  mcpCatalogEntry,
  mcpConnectorSlugSchema,
  type PatchMcpConnectorBody,
  validateMcpConnectorUrl,
} from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, Plus, X } from 'lucide-react';
import { type ClipboardEvent, type MouseEvent, type Ref, useMemo, useRef, useState } from 'react';
import { ApiError } from '../api/client.js';
import { useApiMutations, useMachines, useProjects } from '../api/hooks.js';
import { relativeTime } from '../board/rel-time.js';
import { FORM_CONTROL_CLS, FormField, FormStack } from '../components/form-layout.js';
import { machineDisplayName } from '../components/machine-display-name.js';
import type { NamedMachine } from '../components/machine-identity-context.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Button } from '../components/ui/button.js';
import { Checkbox } from '../components/ui/checkbox.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { Field } from '../components/ui/field.js';
import { Input } from '../components/ui/input.js';
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import { toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { CheckResultPopover } from './provider-editors.js';

const FIELD_CLS = cn(FORM_CONTROL_CLS, 'placeholder:text-content-secondary');

export const DIALOG_FORM_CLS = 'max-w-none text-balance [word-break:keep-all]';

const VALUE_BOX_CLS =
  'm-0 rounded-(--radius-control) bg-muted px-3 py-2 font-mono text-ui text-foreground break-all select-text';

export type McpDialogTarget =
  | { kind: 'catalog'; entry: McpCatalogEntry }
  | { kind: 'custom' }
  | { kind: 'manage'; connector: McpConnectorRecord };

export interface McpSignIn {
  name: string;
  host: string;
  authorizationUrl: string;
  entry?: McpCatalogEntry;
  relay?: {
    flowId: string;
    expiresAt: number;
    callback: McpOAuthRelayCallbackInfo;
  };
}

export type McpOAuthRequest =
  | { kind: 'custom'; slug: string; label: string; url: string }
  | { kind: 'reconnect'; connector: McpConnectorRecord };

type Translate = (text: string, vars?: Record<string, string | number>) => string;

export function connectorProblem(t: Translate, record: McpConnectorRecord): string | null {
  if (record.status === 'connected' || record.status === 'unchecked') return null;
  const name = record.label;
  switch (record.statusReason) {
    case 'unauthorized':
      return t('{name} 拒绝了这个令牌。检查令牌是否填对、有没有过期，然后换一个新的。', { name });
    case 'forbidden':
      return record.authKind === 'github-app'
        ? t('GitHub 拒绝了访问。组织可能要求先做 SSO 授权，或等管理员批准 Cairn 应用。')
        : t('令牌有效，但权限不够。给令牌加上需要的权限后重新连接。');
    case 'timeout':
      return t('{name} 10 秒内没有响应。稍后重新连接。', { name });
    case 'unreachable':
      return t('无法连接这个地址。请检查地址是否正确、服务器是否在线。');
    case 'reconnect':
    case 'expired':
      return t('{name} 的授权已失效，重新连接一次。', { name });
    case 'refresh_rejected':
      return t('{name} 收回了这次授权，重新连接一次。', { name });
    case 'refresh_failed':
      return t('刷新 {name} 的授权时出错，稍后重新连接。', { name });
    default:
      return t('{name} 返回了错误。稍后重新连接。', { name });
  }
}

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const slugOf = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|(?<!-)-+$/g, '')
    .slice(0, 40);

export function deriveServerIdentity(rawUrl: string): { label: string; slug: string } {
  const trimmed = rawUrl.trim();
  const result = validateMcpConnectorUrl(trimmed);
  if (!result.ok) {
    return { label: '', slug: '' };
  }
  const hostname = result.url.hostname.toLowerCase();
  const bare =
    hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  if (IPV4_RE.test(bare) || bare.includes(':')) {
    const slug = slugOf(bare) || 'mcp-server';
    return { label: bare, slug };
  }
  const parts = bare.split('.').filter(Boolean);
  const meaningful =
    parts.length > 2 && (parts[0] === 'mcp' || parts[0] === 'api' || parts[0] === 'www')
      ? parts.slice(1)
      : parts;
  const core = meaningful[0] ?? bare;
  const slug = slugOf(core) || slugOf(bare) || 'mcp-server';
  const label = core
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(' ');
  return { label: label || slug, slug };
}

function mcpUrlErrorMessage(t: Translate, issue: McpConnectorUrlIssue): string {
  switch (issue) {
    case 'http_public_host':
      return t('公网地址必须使用 https://；http:// 仅支持本机、内网或 Tailscale 地址。');
    case 'unsupported_protocol':
      return t('仅支持 https:// 地址，或本机、内网、Tailscale 的 http:// 地址。');
    case 'credentials_or_fragment':
      return t('服务器网址不能包含账号密码或 # 锚点。');
    default:
      return t('请输入完整的服务器网址，例如 https://mcp.example.com 或本机、内网 http:// 地址。');
  }
}

function submitError(t: Translate, error: unknown, transport: 'http' | 'stdio' = 'http'): string {
  if (error instanceof ApiError && error.status === 409) {
    if (error.message.toLowerCase().includes('archived'))
      return t('该项目已归档，请先取消归档后再修改。');
    return t('这个标识已经被占用了，换一个标识再试。');
  }
  if (
    error instanceof ApiError &&
    error.status === 400 &&
    error.message.includes('CAIRN_ALLOW_PRIVATE_MCP_HOSTS')
  )
    return t(
      '服务端尚未放行这个本机或内网 http:// 地址，请先在服务端配置 CAIRN_ALLOW_PRIVATE_MCP_HOSTS 后再试。',
    );
  if (error instanceof ApiError && error.status === 400) {
    if (
      error.message.includes('not an allowed launcher') ||
      error.message.includes('shell wrapper')
    )
      return t('启动命令不受支持，请使用允许的启动器（如 npx、uvx、node、python3 等）。');
    if (error.message.includes('projectId')) return t('请选择一个所属项目。');
    if (transport === 'stdio') return t('命令、参数或标识格式有误，请检查后重试。');
    return t(
      '有字段格式有误。地址需为 https:// 或本机、内网、Tailscale 的 http://，标识只能使用小写字母、数字和连字符（-）。',
    );
  }
  return t('未能保存，请稍后重试。');
}

interface McpConnectorDialogProps {
  target: McpDialogTarget | null;
  live: boolean;
  teamId: string | undefined;
  onClose: () => void;
  onSignIn: (request: McpOAuthRequest) => void;
}

export function McpConnectorDialog({
  target,
  live,
  teamId,
  onClose,
  onSignIn,
}: McpConnectorDialogProps) {
  if (target === null) return null;
  const key = target.kind === 'manage' ? target.connector.id : target.kind;
  if (target.kind === 'catalog')
    return (
      <CatalogConnectDialog
        key={key}
        entry={target.entry}
        live={live}
        teamId={teamId}
        onClose={onClose}
      />
    );
  if (target.kind === 'custom')
    return (
      <CustomServerDialog
        key={key}
        live={live}
        teamId={teamId}
        onClose={onClose}
        onSignIn={onSignIn}
      />
    );
  return (
    <ManageConnectorDialog
      key={key}
      connector={target.connector}
      live={live}
      teamId={teamId}
      onClose={onClose}
      onSignIn={onSignIn}
    />
  );
}

function DialogError({ message }: { message: string | null }) {
  if (message === null) return null;
  return (
    <p role="alert" className="m-0 text-ui text-destructive">
      {message}
    </p>
  );
}

interface FootAction {
  label: string;
  onClick: (event: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
}

function DialogFoot({
  primary,
  onCancel,
  danger,
  secondary,
  primaryRef,
  hideCancel,
}: {
  primary: FootAction & { testId?: string };
  primaryRef?: Ref<HTMLButtonElement>;
  onCancel: () => void;
  danger?: FootAction;
  secondary?: FootAction;
  hideCancel?: boolean;
}) {
  const { t } = useI18n();
  return (
    <div className="flex w-full items-center gap-2">
      {danger !== undefined && (
        <Button
          variant="destructive"
          className={DIALOG_BUTTON}
          onClick={danger.onClick}
          disabled={danger.disabled}
        >
          {danger.label}
        </Button>
      )}
      {secondary !== undefined && (
        <Button
          variant="secondary"
          className={DIALOG_BUTTON}
          onClick={secondary.onClick}
          disabled={secondary.disabled}
        >
          {secondary.label}
        </Button>
      )}
      <span className="flex-1" />
      {hideCancel !== true && (
        <Button variant="secondary" className={DIALOG_BUTTON} onClick={onCancel}>
          {t('取消')}
        </Button>
      )}
      <Button
        variant="primary"
        ref={primaryRef}
        className={DIALOG_BUTTON}
        onClick={primary.onClick}
        disabled={primary.disabled}
        {...(primary.testId !== undefined ? { 'data-testid': primary.testId } : {})}
      >
        {primary.label}
      </Button>
    </div>
  );
}

function TokenField({
  entry,
  value,
  onChange,
  required,
}: {
  entry: McpCatalogEntry;
  value: string;
  onChange: (next: string) => void;
  required: boolean;
}) {
  const { t } = useI18n();
  return (
    <FormField
      label={
        required
          ? t(entry.tokenLabel ?? '令牌')
          : t('{label}（可选）', { label: t(entry.tokenLabel ?? '令牌') })
      }
      htmlFor="mcp-token"
      help={
        <>
          {entry.tokenHelp !== undefined
            ? t(entry.tokenHelp)
            : required
              ? t('加密保存在本机，保存后看不到原文。')
              : null}{' '}
          {entry.tokenHelpUrl !== undefined && (
            <a
              href={entry.tokenHelpUrl}
              target="_blank"
              rel="noreferrer"
              className="whitespace-nowrap text-foreground underline underline-offset-2"
            >
              {t('去 {name} 创建', { name: entry.name })}
            </a>
          )}
        </>
      }
    >
      <Input
        id="mcp-token"
        type="password"
        autoComplete="off"
        spellCheck={false}
        className={FIELD_CLS}
        value={value}
        onChange={(event) => onChange(event.target.value)}
      />
    </FormField>
  );
}

function CatalogConnectDialog({
  entry,
  live,
  teamId,
  onClose,
}: {
  entry: McpCatalogEntry;
  live: boolean;
  teamId: string | undefined;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const [token, setToken] = useState('');
  const [problem, setProblem] = useState<string | null>(null);
  const tokenRequired = !entry.auth.includes('none');
  const pending = mutations.createMcpConnector.isPending;
  const submit = () => {
    if (!live) return onClose();
    const body: CreateMcpConnectorBody = {
      kind: 'catalog',
      catalogId: entry.id,
      slug: entry.id,
      ...(token !== '' ? { token } : {}),
    };
    setProblem(null);
    mutations.createMcpConnector.mutate(body, {
      onSuccess: (record) => {
        const message = connectorProblem(t, record);
        if (message === null) onClose();
        else setProblem(message);
      },
      onError: (error) => setProblem(submitError(t, error)),
    });
  };
  return (
    <DialogShell
      title={t('连接 {name}', { name: entry.name })}
      size="s"
      onClose={onClose}
      footer={
        <DialogFoot
          primary={{
            label: pending ? t('正在连接…') : t('连接'),
            onClick: submit,
            disabled: pending || (tokenRequired && token === ''),
          }}
          onCancel={onClose}
        />
      }
    >
      <FormStack className={DIALOG_FORM_CLS}>
        <TokenField entry={entry} value={token} onChange={setToken} required={tokenRequired} />
        <DialogError message={problem} />
      </FormStack>
    </DialogShell>
  );
}

interface HeaderDraft {
  name: string;
  value: string;
}

const STDIO_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

function parseArgsText(text: string): string[] {
  const trimmed = text.trim();
  return trimmed === '' ? [] : trimmed.split(/\s+/);
}

function normalizeIdList(ids: readonly string[] | null | undefined): string[] {
  return [...new Set(ids ?? [])].sort();
}

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((value, index) => value === b[index]);
}

function resolveEffectiveProjectId(
  scope: 'global' | 'project',
  projectId: string,
  activeProjects: readonly { id: string }[],
): string {
  if (scope !== 'project') return '';
  return activeProjects.some((project) => project.id === projectId)
    ? projectId
    : (activeProjects[0]?.id ?? '');
}

function ProjectSelectField({
  scope,
  projectId,
  activeProjects,
  selectId,
  onProjectChange,
}: {
  scope: 'global' | 'project';
  projectId: string;
  activeProjects: readonly { id: string; name: string }[];
  selectId: string;
  onProjectChange: (next: string) => void;
}) {
  const { t } = useI18n();
  if (scope !== 'project') return null;
  const effectiveProjectId = resolveEffectiveProjectId(scope, projectId, activeProjects);
  return activeProjects.length > 0 ? (
    <FormField label={t('所属项目')} htmlFor={selectId}>
      <Select
        items={activeProjects.map((project) => ({
          value: project.id,
          label: project.name,
        }))}
        value={effectiveProjectId}
        onValueChange={(next) => onProjectChange(next ?? '')}
      >
        <SelectTrigger id={selectId} data-testid="mcp-project-select">
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectGroup>
            {activeProjects.map((project) => (
              <SelectItem key={project.id} value={project.id}>
                {project.name}
              </SelectItem>
            ))}
          </SelectGroup>
        </SelectContent>
      </Select>
    </FormField>
  ) : (
    <p
      data-testid="mcp-project-empty"
      role="status"
      className="m-0 rounded-(--radius-control) bg-muted px-3 py-2 text-ui text-content-secondary"
    >
      {t('暂无可用项目，请先创建或取消归档一个项目，或改用「全局」范围。')}
    </p>
  );
}

function KeyValueRowsField({
  label,
  help,
  rows,
  idPrefix,
  valueTestIdPrefix,
  nameAriaLabel,
  valueAriaLabel,
  removeAriaLabel,
  addLabel,
  namePlaceholder,
  valuePlaceholder,
  onChange,
}: {
  label: string;
  help?: string;
  rows: readonly HeaderDraft[];
  idPrefix: string;
  valueTestIdPrefix?: string;
  nameAriaLabel: string;
  valueAriaLabel: string;
  removeAriaLabel: string;
  addLabel: string;
  namePlaceholder: string;
  valuePlaceholder: string | ((row: HeaderDraft, index: number) => string);
  onChange: (next: HeaderDraft[]) => void;
}) {
  return (
    <FormField label={label} htmlFor={`${idPrefix}-name-0`} help={help}>
      <div className="flex flex-col gap-2">
        {rows.map((row, index) => (
          <div key={index} className="flex items-center gap-2">
            <Input
              id={`${idPrefix}-name-${index}`}
              aria-label={nameAriaLabel}
              spellCheck={false}
              className={cn(FIELD_CLS, 'w-32 flex-none sm:w-40')}
              value={row.name}
              placeholder={namePlaceholder}
              onChange={(event) =>
                onChange(
                  rows.map((item, i) =>
                    i === index ? { ...item, name: event.target.value } : item,
                  ),
                )
              }
            />
            <Input
              {...(valueTestIdPrefix !== undefined
                ? { 'data-testid': `${valueTestIdPrefix}-${index}` }
                : {})}
              aria-label={valueAriaLabel}
              type="password"
              autoComplete="off"
              spellCheck={false}
              className={cn(FIELD_CLS, 'min-w-0 flex-1')}
              value={row.value}
              placeholder={
                typeof valuePlaceholder === 'function'
                  ? valuePlaceholder(row, index)
                  : valuePlaceholder
              }
              onChange={(event) =>
                onChange(
                  rows.map((item, i) =>
                    i === index ? { ...item, value: event.target.value } : item,
                  ),
                )
              }
            />
            <Button
              variant="ghost"
              size="icon"
              aria-label={removeAriaLabel}
              title={removeAriaLabel}
              onClick={() => onChange(rows.filter((_, i) => i !== index))}
            >
              <X aria-hidden />
            </Button>
          </div>
        ))}
        <Button
          variant="secondary"
          size="sm"
          className={`${DIALOG_BUTTON} self-start`}
          onClick={() => onChange([...rows, { name: '', value: '' }])}
        >
          <Plus aria-hidden />
          {addLabel}
        </Button>
      </div>
    </FormField>
  );
}

function MachineFilterField({
  machines,
  selectedMachineIds,
  idPrefix,
  onToggle,
}: {
  machines: readonly (NamedMachine & { id: string })[];
  selectedMachineIds: readonly string[];
  idPrefix: string;
  onToggle: (machineId: string) => void;
}) {
  const { t } = useI18n();
  if (machines.length === 0) return null;
  return (
    <FormField
      label={t('仅在指定执行机生效')}
      htmlFor={`${idPrefix}-${machines[0]?.id ?? 'filter'}`}
      help={t('留空表示同步到全部执行机')}
    >
      <div data-testid="mcp-machine-filter" className="flex flex-col gap-2">
        {machines.map((machine) => (
          <label
            key={machine.id}
            htmlFor={`${idPrefix}-${machine.id}`}
            className="flex items-center gap-2 text-ui text-foreground select-none"
          >
            <Checkbox
              id={`${idPrefix}-${machine.id}`}
              data-testid={`mcp-machine-filter-${machine.id}`}
              checked={selectedMachineIds.includes(machine.id)}
              onCheckedChange={() => onToggle(machine.id)}
            />
            <span className="truncate">{machineDisplayName(machine)}</span>
          </label>
        ))}
      </div>
    </FormField>
  );
}

export function CustomServerDialog({
  live,
  teamId,
  onClose,
  onSignIn,
}: {
  live: boolean;
  teamId: string | undefined;
  onClose: () => void;
  onSignIn: (request: McpOAuthRequest) => void;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const { data: machines = [] } = useMachines(teamId, live && teamId !== undefined);
  const { data: allProjects = [] } = useProjects(teamId, live && teamId !== undefined);
  const activeProjects = useMemo(
    () => allProjects.filter((project) => project.archivedAt === null),
    [allProjects],
  );
  const [transport, setTransport] = useState<'http' | 'stdio'>('http');
  const [selectedMachineIds, setSelectedMachineIds] = useState<string[]>([]);
  const [url, setUrl] = useState('');
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('');
  const [scope, setScope] = useState<'global' | 'project'>('global');
  const [projectId, setProjectId] = useState('');
  const [label, setLabel] = useState('');
  const [slug, setSlug] = useState('');
  const [headers, setHeaders] = useState<HeaderDraft[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [useBrowserSignIn, setUseBrowserSignIn] = useState(false);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [pasteError, setPasteError] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);

  const pending = mutations.createMcpConnector.isPending;
  const parsing = mutations.parseMcpPaste.isPending;
  const trimmedUrl = url.trim();
  const urlValidation = trimmedUrl === '' ? null : validateMcpConnectorUrl(trimmedUrl);
  const urlError =
    urlValidation !== null && !urlValidation.ok ? mcpUrlErrorMessage(t, urlValidation.issue) : null;
  const derived =
    transport === 'stdio'
      ? deriveServerIdentity(command ? `https://${command.split('/').pop() ?? 'stdio'}.local` : '')
      : deriveServerIdentity(url);
  const effectiveLabel = label.trim() !== '' ? label.trim() : derived.label;
  const effectiveSlug = slug.trim() !== '' ? slug.trim() : derived.slug;
  const slugInvalid = slug.trim() !== '' && !mcpConnectorSlugSchema.safeParse(slug.trim()).success;
  const filled = headers.filter((header) => header.name.trim() !== '' && header.value !== '');
  const effectiveProjectId = resolveEffectiveProjectId(scope, projectId, activeProjects);
  const valid =
    (transport === 'stdio' ? command.trim() !== '' : urlValidation?.ok === true) &&
    effectiveLabel !== '' &&
    mcpConnectorSlugSchema.safeParse(effectiveSlug).success &&
    (scope === 'global' || effectiveProjectId !== '');

  const toggleMachineId = (machineId: string) =>
    setSelectedMachineIds((prev) =>
      prev.includes(machineId) ? prev.filter((id) => id !== machineId) : [...prev, machineId],
    );

  const handleUrlPaste = async (event: ClipboardEvent<HTMLInputElement>) => {
    const raw = event.clipboardData.getData('text').trim();
    const looksStructured =
      raw.startsWith('{') ||
      raw.includes('"mcpServers"') ||
      raw.startsWith('curl ') ||
      raw.includes('\n');
    if (!looksStructured || parsing) return;
    event.preventDefault();
    setPasteError(null);
    setPasteNote(null);
    if (!live) return;
    try {
      const {
        parsed: { primary },
      } = await mutations.parseMcpPaste.mutateAsync(raw);
      if (primary.kind === 'stdio') {
        setTransport('stdio');
        if (primary.command) setCommand(primary.command);
        if (Array.isArray(primary.args)) setArgsText(primary.args.join(' '));
        if (primary.name !== '') setLabel(primary.name);
        if (primary.slug !== '') setSlug(primary.slug);
        const parsedEnv = (primary as { env?: Record<string, string> }).env;
        if (parsedEnv !== undefined) {
          const entries = Object.entries(parsedEnv);
          if (entries.length > 0) {
            setHeaders(entries.map(([name, value]) => ({ name, value: String(value) })));
            setAdvancedOpen(true);
          }
        }
        setPasteNote(
          primary.name !== ''
            ? t('已从粘贴的 stdio 配置填入 {name}', { name: primary.name })
            : t('已从粘贴的配置填入本机命令'),
        );
        return;
      }
      if (primary.url !== undefined && primary.url !== '') setUrl(primary.url);
      if (primary.name !== '') setLabel(primary.name);
      if (primary.slug !== '') setSlug(primary.slug);
      if (primary.headers !== undefined) {
        const entries = Object.entries(primary.headers);
        if (entries.length > 0) {
          setHeaders(entries.map(([name, value]) => ({ name, value })));
          setAdvancedOpen(true);
        }
      }
      setPasteNote(
        primary.name !== ''
          ? t('已从粘贴的配置填入 {name}', { name: primary.name })
          : t('已从粘贴的配置填入服务器信息'),
      );
    } catch {
      setPasteError(t('未能解析粘贴内容，请直接输入服务器网址。'));
    }
  };

  const submit = () => {
    if (!live) return onClose();
    setProblem(null);
    const args = parseArgsText(argsText);
    const kv =
      filled.length > 0
        ? Object.fromEntries(filled.map((h) => [h.name.trim(), h.value]))
        : undefined;
    mutations.createMcpConnector.mutate(
      transport === 'stdio'
        ? {
            kind: 'stdio',
            slug: effectiveSlug,
            label: effectiveLabel,
            command: command.trim(),
            args,
            scope,
            ...(scope === 'project' ? { projectId: effectiveProjectId } : {}),
            enabled: true,
            ...(selectedMachineIds.length > 0 ? { machineIds: selectedMachineIds } : {}),
            ...(kv ? { env: kv } : {}),
          }
        : {
            kind: 'custom',
            slug: effectiveSlug,
            label: effectiveLabel,
            url: url.trim(),
            scope,
            ...(scope === 'project' ? { projectId: effectiveProjectId } : {}),
            enabled: true,
            ...(selectedMachineIds.length > 0 ? { machineIds: selectedMachineIds } : {}),
            ...(kv ? { headers: kv } : {}),
          },
      {
        onSuccess: (record) => {
          const message = connectorProblem(t, record);
          if (message === null) onClose();
          else setProblem(message);
        },
        onError: (error) => setProblem(submitError(t, error, transport)),
      },
    );
  };

  const handlePrimary = () => {
    if (useBrowserSignIn && filled.length === 0) {
      onSignIn({ kind: 'custom', slug: effectiveSlug, label: effectiveLabel, url: url.trim() });
      return;
    }
    submit();
  };

  return (
    <DialogShell
      title={t('添加 MCP 服务器')}
      size="s"
      onClose={onClose}
      footer={
        <DialogFoot
          primary={{
            label: pending ? t('正在连接…') : t('添加'),
            onClick: handlePrimary,
            disabled: pending || parsing || !valid,
          }}
          onCancel={onClose}
        />
      }
    >
      <FormStack className={DIALOG_FORM_CLS}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          <SegmentedTabs
            value={transport}
            label={t('连接方式')}
            onChange={setTransport}
            options={[
              { value: 'http', label: t('远程 HTTP'), testId: 'mcp-transport-http' },
              { value: 'stdio', label: t('本机命令 (stdio)'), testId: 'mcp-transport-stdio' },
            ]}
          />
          <SegmentedTabs
            value={scope}
            label={t('生效范围')}
            onChange={(next) => {
              setScope(next);
              if (problem !== null) setProblem(null);
            }}
            options={[
              { value: 'global', label: t('全局'), testId: 'mcp-scope-global' },
              { value: 'project', label: t('项目'), testId: 'mcp-scope-project' },
            ]}
          />
        </div>

        <ProjectSelectField
          scope={scope}
          projectId={projectId}
          activeProjects={activeProjects}
          selectId="mcp-project-select"
          onProjectChange={(next) => {
            setProjectId(next);
            if (problem !== null) setProblem(null);
          }}
        />

        {transport === 'stdio' ? (
          <>
            <FormField label={t('启动命令')} htmlFor="mcp-command">
              <Input
                id="mcp-command"
                data-testid="mcp-command-input"
                className={FIELD_CLS}
                value={command}
                placeholder={t('例如：npx')}
                autoFocus
                spellCheck={false}
                onChange={(event) => {
                  setCommand(event.target.value);
                  if (problem !== null) setProblem(null);
                }}
              />
            </FormField>
            <FormField label={t('命令参数')} htmlFor="mcp-args">
              <Input
                id="mcp-args"
                data-testid="mcp-args-input"
                className={FIELD_CLS}
                value={argsText}
                placeholder={t('例如：-y @modelcontextprotocol/server-filesystem /tmp')}
                spellCheck={false}
                onChange={(event) => setArgsText(event.target.value)}
              />
            </FormField>
          </>
        ) : (
          <FormField label={t('服务器网址')} htmlFor="mcp-url">
            <Input
              id="mcp-url"
              data-testid="mcp-url-input"
              className={FIELD_CLS}
              value={url}
              placeholder="https://mcp.example.com"
              aria-invalid={urlError !== null}
              aria-describedby={urlError !== null ? 'mcp-url-error' : undefined}
              autoFocus
              spellCheck={false}
              onChange={(event) => {
                setUrl(event.target.value);
                setPasteNote(null);
                setPasteError(null);
                if (problem !== null) setProblem(null);
              }}
              onPaste={(event) => void handleUrlPaste(event)}
            />
          </FormField>
        )}

        {pasteError !== null && (
          <p role="alert" className="-mt-2 m-0 text-ui text-destructive">
            {pasteError}
          </p>
        )}
        {urlError !== null && pasteError === null && (
          <p
            id="mcp-url-error"
            data-testid="mcp-url-error"
            role="alert"
            className="-mt-2 m-0 text-ui text-destructive"
          >
            {urlError}
          </p>
        )}
        {pasteNote !== null && pasteError === null && urlError === null && (
          <p className="-mt-2 m-0 text-ui text-content-secondary">{pasteNote}</p>
        )}

        <div className="flex flex-col gap-3">
          <button
            type="button"
            data-testid="mcp-advanced-toggle"
            aria-expanded={advancedOpen}
            onClick={() => setAdvancedOpen((open) => !open)}
            className="inline-flex items-center gap-1.5 self-start rounded-(--radius-control) px-1 py-0.5 text-ui text-content-secondary select-none hover:text-foreground"
          >
            <span>{t('高级设置')}</span>
            <ChevronDown
              aria-hidden
              className={cn(
                'size-4 transition-transform duration-150',
                advancedOpen && 'rotate-180',
              )}
            />
          </button>

          {advancedOpen && (
            <div data-testid="mcp-advanced-panel" className="flex flex-col gap-4 pt-1">
              <FormField label={t('名称')} htmlFor="mcp-label">
                <Input
                  id="mcp-label"
                  className={FIELD_CLS}
                  value={label}
                  placeholder={derived.label !== '' ? derived.label : t('例如：团队知识库')}
                  onChange={(event) => setLabel(event.target.value)}
                />
              </FormField>
              <FormField
                label={t('标识')}
                htmlFor="mcp-slug"
                help={slugInvalid ? t('只能使用小写字母、数字和连字符（-）。') : undefined}
              >
                <Input
                  id="mcp-slug"
                  className={FIELD_CLS}
                  spellCheck={false}
                  value={slug}
                  placeholder={derived.slug !== '' ? derived.slug : t('例如：team-wiki')}
                  onChange={(event) => setSlug(event.target.value)}
                />
              </FormField>
              <KeyValueRowsField
                label={transport === 'stdio' ? t('环境变量') : t('请求头')}
                rows={headers}
                idPrefix="mcp-header"
                nameAriaLabel={transport === 'stdio' ? t('变量名') : t('请求头名称')}
                valueAriaLabel={transport === 'stdio' ? t('变量值') : t('请求头的值')}
                removeAriaLabel={
                  transport === 'stdio' ? t('删除这个环境变量') : t('删除这个请求头')
                }
                addLabel={transport === 'stdio' ? t('添加环境变量') : t('添加请求头')}
                namePlaceholder={transport === 'stdio' ? t('例如：API_KEY') : 'Authorization'}
                valuePlaceholder={transport === 'stdio' ? t('例如：sk-…') : 'Bearer …'}
                onChange={setHeaders}
              />
              <MachineFilterField
                machines={machines}
                selectedMachineIds={selectedMachineIds}
                idPrefix="mcp-machine"
                onToggle={toggleMachineId}
              />
              {transport === 'http' && (
                <label
                  htmlFor="mcp-use-oauth"
                  className="flex items-center gap-2 text-ui text-foreground select-none"
                >
                  <Checkbox
                    id="mcp-use-oauth"
                    checked={useBrowserSignIn}
                    disabled={filled.length > 0}
                    onCheckedChange={(checked) => setUseBrowserSignIn(checked === true)}
                  />
                  <span>{t('通过浏览器登录授权')}</span>
                </label>
              )}
            </div>
          )}
        </div>

        <DialogError message={problem} />
      </FormStack>
    </DialogShell>
  );
}

function ManageConnectorDialog({
  connector,
  live,
  teamId,
  onClose,
  onSignIn,
}: {
  connector: McpConnectorRecord;
  live: boolean;
  teamId: string | undefined;
  onClose: () => void;
  onSignIn: (request: McpOAuthRequest) => void;
}) {
  const { t } = useI18n();
  const mutations = useApiMutations(teamId);
  const { data: machines = [] } = useMachines(teamId, live && teamId !== undefined);
  const { data: allProjects = [] } = useProjects(teamId, live && teamId !== undefined);
  const activeProjects = useMemo(
    () => allProjects.filter((project) => project.archivedAt === null),
    [allProjects],
  );
  const entry = connector.catalogId !== null ? mcpCatalogEntry(connector.catalogId) : undefined;
  const [token, setToken] = useState('');
  const [current, setCurrent] = useState(connector);
  const [url, setUrl] = useState(connector.url ?? '');
  const [command, setCommand] = useState(connector.command ?? '');
  const [argsText, setArgsText] = useState((connector.args ?? []).join(' '));
  const [envRows, setEnvRows] = useState<HeaderDraft[]>(() =>
    (connector.envKeys ?? []).map((name) => ({ name, value: '' })),
  );
  const [scope, setScope] = useState<'global' | 'project'>(connector.scope ?? 'global');
  const [projectId, setProjectId] = useState(connector.projectId ?? '');
  const [selectedMachineIds, setSelectedMachineIds] = useState<string[]>(
    connector.machineIds ?? [],
  );
  const [saveError, setSaveError] = useState<string | null>(null);
  const [report, setReport] = useState<RecheckReport | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const primaryRef = useRef<HTMLButtonElement>(null);

  const isStdio = current.transport === 'stdio';
  const github = current.authKind === 'github-app';
  const oauth = current.authKind === 'oauth' || github;
  const needsAuth = oauth && current.status === 'needs_auth';
  const signInAgain = needsAuth || (oauth && SIGN_IN_REASONS.has(current.statusReason ?? ''));
  const healthy = current.status === 'connected' && connectorProblem(t, current) === null;
  const urlEditable = !isStdio && !oauth && current.catalogId === null;
  const trimmedUrl = url.trim();
  const manageUrlDirty = urlEditable && trimmedUrl !== (current.url ?? '');
  const manageUrlValidation = manageUrlDirty ? validateMcpConnectorUrl(trimmedUrl) : null;
  const manageUrlError =
    manageUrlValidation !== null && !manageUrlValidation.ok
      ? mcpUrlErrorMessage(t, manageUrlValidation.issue)
      : null;

  const trimmedCommand = command.trim();
  const parsedArgs = parseArgsText(argsText);
  const currentArgs = current.args ?? [];
  const commandDirty = isStdio && trimmedCommand !== (current.command ?? '');
  const argsDirty = isStdio && !arraysEqual(parsedArgs, currentArgs);
  const effectiveProjectId = resolveEffectiveProjectId(scope, projectId, activeProjects);
  const currentScope = current.scope ?? 'global';
  const currentProjectId = current.projectId ?? '';
  const scopeDirty =
    isStdio &&
    (scope !== currentScope ||
      (scope === 'project' &&
        effectiveProjectId !== '' &&
        effectiveProjectId !== currentProjectId));
  const filledEnv = envRows.filter((row) => row.name.trim() !== '' && row.value !== '');
  const invalidEnvKey = envRows.some(
    (row) => row.value !== '' && !STDIO_ENV_KEY_RE.test(row.name.trim()),
  );
  const envCleared = isStdio && (current.envKeys?.length ?? 0) > 0 && envRows.length === 0;
  const envDirty = isStdio && (filledEnv.length > 0 || envCleared);
  const machineIdsDirty =
    isStdio &&
    !arraysEqual(normalizeIdList(current.machineIds), normalizeIdList(selectedMachineIds));

  const stdioEdit: PatchMcpConnectorBody = {
    ...(commandDirty ? { command: trimmedCommand } : {}),
    ...(argsDirty ? { args: parsedArgs } : {}),
    ...(scopeDirty ? { scope, projectId: scope === 'project' ? effectiveProjectId : null } : {}),
    ...(envDirty
      ? {
          env: envCleared
            ? {}
            : Object.fromEntries(filledEnv.map((row) => [row.name.trim(), row.value])),
        }
      : {}),
    ...(machineIdsDirty
      ? { machineIds: selectedMachineIds.length > 0 ? selectedMachineIds : null }
      : {}),
  };
  const httpEdit: PatchMcpConnectorBody = {
    ...(token !== '' ? { token } : {}),
    ...(manageUrlDirty ? { url: trimmedUrl } : {}),
  };
  const edit = isStdio ? stdioEdit : httpEdit;
  const dirty = Object.keys(edit).length > 0;
  const stdioValid =
    trimmedCommand !== '' && (scope === 'global' || effectiveProjectId !== '') && !invalidEnvKey;
  const canSubmit = isStdio ? stdioValid : manageUrlError === null;
  const pending =
    mutations.patchMcpConnector.isPending ||
    mutations.checkMcpConnector.isPending ||
    mutations.deleteMcpConnector.isPending;

  const toggleMachineId = (machineId: string) =>
    setSelectedMachineIds((prev) =>
      prev.includes(machineId) ? prev.filter((id) => id !== machineId) : [...prev, machineId],
    );

  const settle = (anchor: Element, failure: (error: unknown) => string | null) => ({
    onSuccess: (record: McpConnectorRecord) => {
      setCurrent(record);
      setToken('');
      setUrl(record.url ?? '');
      setReport({ phase: 'done', record, anchor, open: true });
    },
    onError: (error: unknown) =>
      setReport({ phase: 'unfinished', message: failure(error), anchor, open: true }),
  });
  const save = (event: MouseEvent<HTMLButtonElement>) => {
    if (!live) return onClose();
    setSaveError(null);
    if (isStdio) {
      mutations.patchMcpConnector.mutate(
        { id: current.id, body: stdioEdit },
        {
          onSuccess: (record) => {
            setCurrent(record);
            setCommand(record.command ?? '');
            setArgsText((record.args ?? []).join(' '));
            setEnvRows((record.envKeys ?? []).map((name) => ({ name, value: '' })));
            setScope(record.scope ?? 'global');
            setProjectId(record.projectId ?? '');
            setSelectedMachineIds(record.machineIds ?? []);
            toastSuccess(t('已保存'));
            onClose();
          },
          onError: (error) => setSaveError(submitError(t, error, 'stdio')),
        },
      );
      return;
    }
    const anchor = event.currentTarget;
    setReport({ phase: 'checking', anchor, open: true });
    mutations.patchMcpConnector.mutate(
      { id: current.id, body: edit },
      settle(anchor, (error) => submitError(t, error)),
    );
  };
  const reconnectNow = (event: MouseEvent<HTMLButtonElement>) => {
    if (!live) return onClose();
    const anchor = event.currentTarget;
    setSaveError(null);
    setReport({ phase: 'checking', anchor, open: true });
    mutations.checkMcpConnector.mutate(
      current.id,
      settle(anchor, () => null),
    );
  };
  const checking = report?.phase === 'checking';
  const checkingMessage = t('正在检查 {name} 能不能连上…', { name: current.label });
  const closeReport = () => setReport((prev) => (prev === null ? null : { ...prev, open: false }));
  const showProblem = () =>
    setReport({ phase: 'done', record: current, anchor: primaryRef.current, open: true });
  const remove = () => {
    if (mutations.deleteMcpConnector.isPending) return;
    if (!live) {
      setConfirmDelete(false);
      return onClose();
    }
    mutations.deleteMcpConnector.mutate(current.id, {
      onSuccess: () => {
        setConfirmDelete(false);
        onClose();
      },
      onError: (error) => {
        setConfirmDelete(false);
        setSaveError(submitError(t, error, isStdio ? 'stdio' : 'http'));
      },
    });
  };
  const signIn = {
    label: t('重新连接'),
    onClick: () => onSignIn({ kind: 'reconnect', connector: current }),
    disabled: pending,
  };
  const done = { label: t('完成'), onClick: onClose };
  const primary: FootAction = dirty
    ? {
        label: isStdio && pending ? t('正在保存…') : t('保存'),
        onClick: save,
        disabled: pending || !canSubmit,
      }
    : isStdio
      ? done
      : signInAgain
        ? signIn
        : !healthy
          ? { label: t('重新连接'), onClick: reconnectNow, disabled: pending }
          : done;
  const nothingToSave = !dirty && (isStdio || healthy);
  const existingEnvKeySet = new Set(current.envKeys ?? []);
  const machineById = new Map(machines.map((machine) => [machine.id, machine]));
  const availabilityEntries = Object.entries(current.machineAvailability ?? {});

  if (confirmDelete)
    return (
      <DeleteConfirm
        open
        busy={mutations.deleteMcpConnector.isPending}
        title={t('删除连接？')}
        name={current.label}
        consequence={t('删除后任务不能再用它的工具。')}
        ariaLabel={t('删除连接')}
        onClose={() => {
          if (!mutations.deleteMcpConnector.isPending) setConfirmDelete(false);
        }}
        onConfirm={remove}
      />
    );
  return (
    <DialogShell
      title={current.label}
      subtitle={
        isStdio && current.status === 'unchecked' ? (
          <span className="text-ui text-content-secondary">{t('本机命令 (stdio)')}</span>
        ) : (
          <span className="relative block">
            <span className={checking ? 'invisible' : undefined}>
              {current.status === 'error' ? (
                <Button
                  variant="ghost"
                  aria-haspopup="dialog"
                  aria-expanded={report?.open === true}
                  disabled={checking}
                  onClick={showProblem}
                  className="relative h-auto min-h-0 rounded-(--radius-tile) border-0 p-0 text-ui font-normal after:absolute aria-expanded:bg-transparent after:-inset-1 hover:bg-transparent dark:hover:bg-transparent pointer-coarse:after:-inset-3"
                >
                  <ConnectorStatus record={current} />
                </Button>
              ) : (
                <ConnectorStatus record={current} />
              )}
            </span>
            {checking && !report.open && (
              <span role="status" className="absolute inset-0 truncate">
                {checkingMessage}
              </span>
            )}
          </span>
        )
      }
      size="s"
      initialFocus={primaryRef}
      onClose={onClose}
      {...(report?.open === true
        ? {
            onEscapeWhileNested: () => {
              closeReport();
              if (report.anchor instanceof HTMLElement) report.anchor.focus();
            },
          }
        : {})}
      footer={
        <DialogFoot
          primaryRef={primaryRef}
          primary={primary}
          onCancel={onClose}
          hideCancel={nothingToSave}
          danger={{ label: t('删除'), onClick: () => setConfirmDelete(true), disabled: pending }}
          {...(!isStdio && oauth && healthy && !dirty ? { secondary: signIn } : {})}
        />
      }
    >
      <FormStack className={DIALOG_FORM_CLS}>
        {isStdio ? (
          <>
            <FormField label={t('启动命令')} htmlFor="mcp-manage-command">
              <Input
                id="mcp-manage-command"
                data-testid="mcp-manage-command-input"
                className={FIELD_CLS}
                value={command}
                placeholder={t('例如：npx')}
                spellCheck={false}
                onChange={(event) => {
                  setCommand(event.target.value);
                  if (saveError !== null) setSaveError(null);
                }}
              />
            </FormField>
            <FormField label={t('命令参数')} htmlFor="mcp-manage-args">
              <Input
                id="mcp-manage-args"
                data-testid="mcp-manage-args-input"
                className={FIELD_CLS}
                value={argsText}
                placeholder={t('例如：-y @modelcontextprotocol/server-filesystem /tmp')}
                spellCheck={false}
                onChange={(event) => {
                  setArgsText(event.target.value);
                  if (saveError !== null) setSaveError(null);
                }}
              />
            </FormField>
            <FormField label={t('生效范围')} htmlFor="mcp-manage-scope">
              <SegmentedTabs
                value={scope}
                label={t('生效范围')}
                onChange={(next) => {
                  setScope(next);
                  if (saveError !== null) setSaveError(null);
                }}
                options={[
                  { value: 'global', label: t('全局'), testId: 'mcp-scope-global' },
                  { value: 'project', label: t('项目'), testId: 'mcp-scope-project' },
                ]}
              />
            </FormField>
            <ProjectSelectField
              scope={scope}
              projectId={projectId}
              activeProjects={activeProjects}
              selectId="mcp-manage-project-select"
              onProjectChange={(next) => {
                setProjectId(next);
                if (saveError !== null) setSaveError(null);
              }}
            />
            <KeyValueRowsField
              label={t('环境变量')}
              help={
                (current.envKeys?.length ?? 0) > 0
                  ? t('不回显已保存的密钥；仅输入非空的新值时才会覆盖。')
                  : undefined
              }
              rows={envRows}
              idPrefix="mcp-manage-env"
              valueTestIdPrefix="mcp-manage-env-value"
              nameAriaLabel={t('变量名')}
              valueAriaLabel={t('变量值')}
              removeAriaLabel={t('删除这个环境变量')}
              addLabel={t('添加环境变量')}
              namePlaceholder={t('例如：API_KEY')}
              valuePlaceholder={(row) =>
                existingEnvKeySet.has(row.name.trim())
                  ? t('已保存，留空则保留当前值')
                  : t('例如：sk-…')
              }
              onChange={(next) => {
                setEnvRows(next);
                if (saveError !== null) setSaveError(null);
              }}
            />
            {invalidEnvKey && (
              <p role="alert" className="-mt-2 m-0 text-ui text-destructive">
                {t('变量名须以字母或下划线开头，只能含字母、数字和下划线。')}
              </p>
            )}
            <MachineFilterField
              machines={machines}
              selectedMachineIds={selectedMachineIds}
              idPrefix="mcp-manage-machine"
              onToggle={toggleMachineId}
            />
            {availabilityEntries.length > 0 && (
              <FormField label={t('执行机可用状态')} htmlFor="mcp-machine-availability">
                <div
                  id="mcp-machine-availability"
                  data-testid="mcp-machine-availability"
                  className="flex flex-col gap-1.5 rounded-(--radius-card) bg-group px-3 py-2"
                >
                  {availabilityEntries.map(([machineId, avail]) => {
                    const machine = machineById.get(machineId);
                    const machineName =
                      machine === undefined ? machineId : machineDisplayName(machine);
                    const statusText = avail.available
                      ? t('{name}：可用', { name: machineName })
                      : avail.reason === 'command_not_found'
                        ? t('{name}：未安装命令', { name: machineName })
                        : t('{name}：不可用', { name: machineName });
                    return (
                      <div
                        key={machineId}
                        className="flex items-center gap-2 text-ui text-foreground"
                        title={!avail.available && avail.reason ? avail.reason : undefined}
                      >
                        <span
                          aria-hidden
                          className={cn(
                            'size-1.5 flex-none rounded-full',
                            avail.available ? 'bg-running' : 'bg-destructive',
                          )}
                        />
                        <span className="min-w-0 truncate">{statusText}</span>
                      </div>
                    );
                  })}
                </div>
              </FormField>
            )}
          </>
        ) : (
          <>
            {urlEditable ? (
              <>
                <FormField label={t('地址')} htmlFor="mcp-manage-url">
                  <Input
                    id="mcp-manage-url"
                    className={FIELD_CLS}
                    spellCheck={false}
                    aria-invalid={manageUrlError !== null}
                    aria-describedby={manageUrlError !== null ? 'mcp-manage-url-error' : undefined}
                    value={url}
                    onChange={(event) => setUrl(event.target.value)}
                  />
                </FormField>
                {manageUrlError !== null && (
                  <p
                    id="mcp-manage-url-error"
                    data-testid="mcp-manage-url-error"
                    role="alert"
                    className="-mt-2 m-0 text-ui text-destructive"
                  >
                    {manageUrlError}
                  </p>
                )}
              </>
            ) : (
              <Field>
                <span className="text-ui font-medium text-foreground">{t('地址')}</span>
                <p className={VALUE_BOX_CLS}>{current.url}</p>
              </Field>
            )}
            {github && (
              <p
                data-testid="mcp-github-delete-note"
                className="m-0 text-ui text-content-secondary"
              >
                <span className="block">{t('删除只移除 Cairn 里的连接。')}</span>
                <span className="block">{t('Cairn 发 PR 也靠这份授权，别去 GitHub 撤销。')}</span>
              </p>
            )}
            {oauth && !github && (
              <p className="m-0 text-ui text-content-secondary">
                {t(
                  '用浏览器登录连接。删除只移除本机保存的令牌，{name} 中的授权需要在它的设置里撤销。',
                  {
                    name: current.label,
                  },
                )}
              </p>
            )}
            {!oauth && entry?.auth.includes('token') && (
              <TokenField
                entry={
                  current.authKind === 'none'
                    ? entry
                    : {
                        ...entry,
                        tokenLabel: t('换一个{label}', { label: t(entry.tokenLabel ?? '令牌') }),
                      }
                }
                value={token}
                onChange={setToken}
                required={current.authKind !== 'none'}
              />
            )}
          </>
        )}
        <DialogError message={saveError} />
      </FormStack>
      {report !== null && (
        <RecheckResult
          name={current.label}
          checkingMessage={checkingMessage}
          report={report}
          onClose={closeReport}
        />
      )}
    </DialogShell>
  );
}

const SIGN_IN_REASONS = new Set(['reconnect', 'expired', 'refresh_rejected']);

type RecheckReport = { anchor: Element | null; open: boolean } & (
  | { phase: 'checking' }
  | { phase: 'done'; record: McpConnectorRecord }
  | { phase: 'unfinished'; message: string | null }
);

function RecheckResult({
  name,
  checkingMessage,
  report,
  onClose,
}: {
  name: string;
  checkingMessage: string;
  report: RecheckReport;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const record = report.phase === 'done' ? report.record : null;
  const problem = record === null ? null : connectorProblem(t, record);
  const ok = record?.status === 'connected' && problem === null;
  const sentence =
    report.phase === 'checking'
      ? checkingMessage
      : ok
        ? t('{name} 回应了，能用。', { name })
        : (problem ??
          (report.phase === 'unfinished' ? report.message : null) ??
          t('未能完成检查，请稍后重试。'));
  const detail =
    record === null || (!ok && problem === null)
      ? null
      : [
          { label: t('检查内容'), value: 'tools/list', code: true },
          { label: t('时间'), value: relativeTime(record.checkedAt, Date.now(), t) },
        ];
  return (
    <CheckResultPopover
      anchor={report.anchor}
      open={report.open}
      onClose={onClose}
      tone={report.phase === 'checking' ? 'checking' : ok ? 'ok' : 'fail'}
      sentence={sentence}
      detail={detail}
      testId="mcp-recheck-result"
    />
  );
}

export function ConnectorStatus({ record }: { record: McpConnectorRecord }) {
  const { t } = useI18n();
  if (record.status === 'connected')
    return (
      <span className="inline-flex items-center gap-1.5 text-ui text-content-secondary">
        <span aria-hidden className="size-1.5 flex-none rounded-full bg-running" />
        {record.account !== null && record.toolCount !== null
          ? t('已连接 · @{login} · {n} 个工具', { login: record.account, n: record.toolCount })
          : record.toolCount !== null
            ? t('已连接 · {n} 个工具', { n: record.toolCount })
            : t('已连接')}
      </span>
    );
  if (record.status === 'needs_auth')
    return (
      <span className="inline-flex items-center gap-1.5 text-ui text-foreground">
        <span aria-hidden className="size-1.5 flex-none rounded-full bg-(--card-button)" />
        {t('需要重新授权')}
      </span>
    );
  if (record.status === 'error')
    return (
      <span className="inline-flex items-center gap-1.5 text-ui text-destructive">
        <span aria-hidden className="size-1.5 flex-none rounded-full bg-destructive" />
        {t('无法连接')}
      </span>
    );
  return <span className="text-ui text-content-secondary">{t('未检查')}</span>;
}

function relayValidationMessage(
  t: Translate,
  reason:
    | 'invalid_url'
    | 'non_loopback_host'
    | 'port_mismatch'
    | 'path_mismatch'
    | 'missing_state'
    | 'state_mismatch',
): string {
  switch (reason) {
    case 'non_loopback_host':
      return t('回调地址必须是本机回环地址。');
    case 'port_mismatch':
    case 'path_mismatch':
      return t('这个回调地址和本次登录不匹配，请完整复制浏览器地址栏里的回调链接。');
    case 'missing_state':
    case 'state_mismatch':
      return t('回调地址里的登录校验参数不匹配，请重新发起登录。');
    default:
      return t('请粘贴浏览器授权后跳转到的完整回调地址。');
  }
}

export function McpSignInDialog({
  signIn,
  onLeave,
  onClose,
  onUseToken,
  onCompleteRelay,
}: {
  signIn: McpSignIn;
  onLeave: () => void;
  onClose: () => void;
  onUseToken: (entry: McpCatalogEntry) => void;
  onCompleteRelay?: (query: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const { entry, relay } = signIn;
  const [callbackInput, setCallbackInput] = useState('');
  const [relayError, setRelayError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const submitRelay = async () => {
    if (relay === undefined || onCompleteRelay === undefined) return;
    const extracted = extractRelayedCallbackQuery(callbackInput, relay.callback);
    if (!extracted.ok) {
      setRelayError(relayValidationMessage(t, extracted.reason));
      return;
    }
    setRelayError(null);
    setSubmitting(true);
    try {
      await onCompleteRelay(extracted.query);
    } catch (error) {
      setRelayError(
        error instanceof Error && error.message !== ''
          ? error.message
          : t('未能完成登录，请重新尝试。'),
      );
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <DialogShell
      title={t('前往 {host} 登录', { host: signIn.host })}
      size={relay !== undefined ? 'm' : 's'}
      busy={submitting}
      onClose={onClose}
      footer={
        relay !== undefined ? (
          <DialogFoot
            primary={{
              label: submitting ? t('正在完成…') : t('完成连接'),
              testId: 'mcp-relay-submit',
              disabled: submitting || callbackInput.trim() === '',
              onClick: () => void submitRelay(),
            }}
            onCancel={onClose}
            {...(entry?.auth.includes('token')
              ? { secondary: { label: t('改用令牌'), onClick: () => onUseToken(entry) } }
              : {})}
          />
        ) : (
          <DialogFoot
            primary={{
              label: t('前往登录'),
              onClick: () => {
                onLeave();
                window.location.assign(signIn.authorizationUrl);
              },
            }}
            onCancel={onClose}
            {...(entry?.auth.includes('token')
              ? { secondary: { label: t('改用令牌'), onClick: () => onUseToken(entry) } }
              : {})}
          />
        )
      }
    >
      <FormStack className={DIALOG_FORM_CLS}>
        <p className="m-0 text-ui text-foreground">
          {relay !== undefined
            ? t('在新标签页完成授权后，把浏览器地址栏里的回调链接粘贴到下方。')
            : t('登录并授权后会自动回到这里。')}
        </p>
        <p data-testid="mcp-signin-host" className={VALUE_BOX_CLS}>
          {signIn.host}
        </p>
        <p className="m-0 text-ui text-content-secondary">
          {t('先确认这个网址属于 {name}，不认识就取消。', { name: signIn.name })}
        </p>
        {relay !== undefined && (
          <>
            <div>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                data-testid="mcp-relay-open"
                onClick={() => {
                  onLeave();
                  window.open(signIn.authorizationUrl, '_blank', 'noopener,noreferrer');
                }}
              >
                {t('前往登录')}
              </Button>
            </div>
            <FormField label={t('回调地址')} htmlFor="mcp-relay-callback">
              <Input
                id="mcp-relay-callback"
                data-testid="mcp-relay-callback-input"
                className={FIELD_CLS}
                spellCheck={false}
                placeholder={t('例如：http://127.0.0.1:{port}{path}?code=…', {
                  port: relay.callback.port,
                  path: relay.callback.path,
                })}
                value={callbackInput}
                onChange={(event) => {
                  setCallbackInput(event.target.value);
                  if (relayError !== null) setRelayError(null);
                }}
              />
            </FormField>
            <DialogError message={relayError} />
          </>
        )}
      </FormStack>
    </DialogShell>
  );
}
