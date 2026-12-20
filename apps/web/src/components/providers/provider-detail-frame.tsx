import { cn } from 'cn';
import { Pencil, Play, X } from 'lucide-react';
import { Fragment, type ReactNode, useRef, useState } from 'react';
import { useI18n } from '../../i18n/provider.js';
import { isImeComposing } from '../../lib/ime.js';
import { failureOf, type ModelCheck } from '../../resources/provider-check-state.js';
import { IconTooltip } from '../icon-tooltip.js';
import { ModelIdentity } from '../model-identity.js';
import { SETTINGS_SECTION_TITLE_CLS } from '../settings-list.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Separator } from '../ui/separator.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';
import { type ProviderMark, ProviderMarkTile } from './provider-panel.js';

function RenameTitle({ name, onRename }: { name: string; onRename: (next: string) => unknown }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<string | null>(null);
  const cancelledRef = useRef(false);
  if (draft !== null) {
    const commit = () => {
      if (cancelledRef.current) {
        cancelledRef.current = false;
        return;
      }
      const next = draft.trim();
      if (next === '' || next === name) {
        setDraft(null);
        return;
      }
      Promise.resolve(onRename(next)).then(
        () => setDraft(null),
        () => {},
      );
    };
    return (
      <Input
        autoFocus
        aria-label={t('名称')}
        data-testid="provider-rename-input"
        value={draft}
        onFocus={(event) => {
          cancelledRef.current = false;
          event.currentTarget.select();
        }}
        onChange={(event) => {
          cancelledRef.current = false;
          setDraft(event.target.value);
        }}
        onBlur={commit}
        onKeyDown={(event) => {
          if (isImeComposing(event)) return;
          if (event.key === 'Enter') {
            cancelledRef.current = false;
            commit();
          }
          if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            cancelledRef.current = true;
            setDraft(null);
          }
        }}
        className="-ml-1.5 h-7 rounded-(--radius-control) px-1.5 text-body font-medium md:text-body"
      />
    );
  }
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            data-testid="provider-rename"
            onClick={() => setDraft(name)}
            className="group/rename -ml-1.5 h-7 max-w-full justify-start gap-1 px-1.5 text-body font-medium text-foreground"
          />
        }
      >
        <span className="truncate">{name}</span>
        <Pencil
          aria-hidden
          className="hidden size-4 flex-none text-content-secondary group-hover/rename:block group-focus-visible/rename:block"
        />
      </TooltipTrigger>
      <TooltipContent sideOffset={6}>{t('点击改名')}</TooltipContent>
    </Tooltip>
  );
}

function ProviderEditorHead({
  Mark,
  name,
  kind,
  attention,
  version,
  aside,
  onRename,
}: {
  Mark: ProviderMark;
  name: string;
  attention?: string | undefined;
  /** The parts of the line under the name, joined by ` · `; a line wraps only after a dot, never inside a part. */
  kind: readonly string[];
  version?: string | null;
  aside?: ReactNode;
  onRename?: (next: string) => unknown;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <ProviderMarkTile Mark={Mark} />
      {/* Narrower than 8rem, the version and actions wrap to a second row so the name and its line keep their words. */}
      <div className="flex min-w-32 flex-1 basis-0 flex-col items-start">
        {onRename === undefined ? (
          <h2 className="m-0 max-w-full truncate text-body font-medium text-foreground">{name}</h2>
        ) : (
          <h2 className="m-0 flex max-w-full min-w-0 self-stretch">
            <RenameTitle key={name} name={name} onRename={onRename} />
          </h2>
        )}
        <span
          data-testid="provider-kind"
          className="max-w-full wrap-anywhere text-ui text-content-secondary tabular-nums"
        >
          {kind.map((part, index) => (
            <Fragment key={part}>
              {index > 0 && ' '}
              <span className="inline-block max-w-full">
                {part}
                {(index < kind.length - 1 || attention !== undefined) && ' ·'}
              </span>
            </Fragment>
          ))}
          {attention !== undefined && (
            <>
              {' '}
              <span
                data-testid="provider-attention"
                className="inline-block max-w-full text-(--accent-text)"
              >
                {attention}
              </span>
            </>
          )}
        </span>
      </div>
      {version != null && <code className="text-ui text-content-secondary">v{version}</code>}
      {aside != null && <div className="ml-auto flex-none">{aside}</div>}
    </div>
  );
}

export function ModelChip({
  id,
  provider,
  label = id,
  dead,
  check,
  busy,
  badge,
  meta,
  testId = 'provider-model',
  onTest,
  onRemove,
}: {
  id: string;
  provider?: string;
  label?: string;
  dead: boolean;
  badge?: ReactNode;
  meta?: ReactNode;
  testId?: string;
  check: ModelCheck | undefined;
  busy: boolean;
  onTest?: (anchor: Element) => void;
  onRemove?: () => void;
}) {
  const { t } = useI18n();
  const failure = failureOf(check);
  const running = check?.phase === 'running';
  return (
    <div
      data-testid={testId}
      data-model-id={id}
      data-liveness={dead ? 'dead' : 'alive'}
      data-check={
        check === undefined ? 'none' : running ? check.phase : failure === null ? 'ok' : 'failed'
      }
      className="flex min-h-10 w-full min-w-0 items-center gap-2 px-0 py-1.5 text-ui text-foreground pointer-coarse:min-h-11"
    >
      <ModelIdentity
        mark
        model={provider === undefined ? { modelId: id } : { modelId: id, provider }}
      />
      <span className="flex min-w-0 flex-1 items-center gap-2">
        {label === id ? (
          <code
            className={cn(
              'min-w-0 truncate font-mono text-caption text-foreground',
              dead && 'text-content-secondary line-through',
            )}
          >
            {id}
          </code>
        ) : (
          <span
            className={cn(
              'min-w-0 truncate [overflow-wrap:anywhere]',
              dead && 'text-content-secondary line-through',
            )}
          >
            {label}
          </span>
        )}
        {badge}
      </span>
      {meta}
      {dead && <span className="flex-none text-ui text-content-secondary">{t('已下架')}</span>}
      {(onTest !== undefined || onRemove !== undefined) && (
        <span className="ml-auto inline-flex flex-none items-center gap-0.5">
          {onTest !== undefined && (
            <IconTooltip
              label={t('测试 {name}', { name: label })}
              trigger={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-content-secondary max-sm:size-11 pointer-coarse:size-11"
                  disabled={running}
                  onClick={(event) => onTest(event.currentTarget)}
                />
              }
            >
              <Play aria-hidden />
            </IconTooltip>
          )}
          {onRemove !== undefined && (
            <IconTooltip
              label={t('移除 {name}', { name: label })}
              trigger={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  className="text-content-secondary max-sm:size-11 pointer-coarse:size-11"
                  disabled={busy}
                  onClick={onRemove}
                />
              }
            >
              <X aria-hidden />
            </IconTooltip>
          )}
        </span>
      )}
    </div>
  );
}

export type ModelChipProps = Parameters<typeof ModelChip>[0];

export function ProviderDetailFrame({
  kind,
  head,
  connection,
  models,
  footer,
  children,
}: {
  kind: 'subscription' | 'key';
  head: {
    Mark: ProviderMark;
    name: string;
    status: readonly string[];
    attention?: string | undefined;
    onRename?: (next: string) => unknown;
    aside?: ReactNode;
  };
  connection: { title: string; actions?: ReactNode; body: ReactNode };
  models?: {
    rows: readonly ModelChipProps[];
    summary: string | null;
    empty: string;
    actions?: ReactNode;
    after?: ReactNode;
  };
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div data-testid="provider-detail" data-kind={kind} className="flex min-h-0 flex-1 flex-col">
      <div className="flex-none px-4 pt-3.5 pb-3">
        <ProviderEditorHead
          Mark={head.Mark}
          name={head.name}
          kind={head.status}
          attention={head.attention}
          {...(head.onRename === undefined ? {} : { onRename: head.onRename })}
          aside={head.aside}
        />
      </div>
      <Separator />
      <div
        data-testid="provider-detail-scroll"
        className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-4 pt-3 pb-4 max-md:overflow-visible"
      >
        <section data-testid="provider-connection" className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
            <h3 className={SETTINGS_SECTION_TITLE_CLS}>{connection.title}</h3>
            {connection.actions !== undefined && (
              <span className="ml-auto flex items-center gap-2">{connection.actions}</span>
            )}
          </div>
          <div className="-mx-2 flex min-w-0 flex-col">{connection.body}</div>
        </section>
        {models !== undefined && (
          <section data-testid="provider-models" className="flex min-w-0 flex-col gap-2">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-2">
              <h3 className={SETTINGS_SECTION_TITLE_CLS}>{t('模型')}</h3>
              {models.summary !== null && (
                <span
                  data-testid="provider-models-summary"
                  className="text-ui text-content-secondary"
                >
                  {models.summary}
                </span>
              )}
              {models.actions !== undefined && (
                <span className="ml-auto flex items-center gap-2 max-sm:w-full max-sm:justify-end">
                  {models.actions}
                </span>
              )}
            </div>
            {models.rows.length === 0 ? (
              <p className="m-0 py-1 text-ui text-content-secondary">{models.empty}</p>
            ) : (
              <div>
                {models.rows.map((row) => (
                  <ModelChip key={row.id} {...row} />
                ))}
              </div>
            )}
            {models.after}
          </section>
        )}
      </div>
      {footer !== undefined && (
        <>
          <Separator />
          {footer}
        </>
      )}
      {children}
    </div>
  );
}
