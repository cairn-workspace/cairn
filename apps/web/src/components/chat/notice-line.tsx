import { cn } from 'cn';
import { ChevronDown, CircleAlert, Clock, Copy } from 'lucide-react';
import {
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type SVGProps,
  useId,
  useState,
} from 'react';
import { useI18n } from '../../i18n/provider.js';
import { useCopyWithToast } from '../copy-icon-button.js';
import { Disclosure } from '../disclosure.js';
import { IconTooltip } from '../icon-tooltip.js';
import { InfoTip } from '../info-tip.js';
import { Button } from '../ui/button.js';
import { Marker, MarkerContent, MarkerIcon } from '../ui/marker.js';

export interface NoticeDetail {
  lines: string[];
  raw: string;
}

export function DisclosureToggle({
  label,
  openLabel = label,
  open,
  controls,
  onToggle,
  testId,
  className,
}: {
  label: string;
  openLabel?: string;
  open: boolean;
  controls: string;
  onToggle: () => void;
  testId: string;
  className?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      aria-expanded={open}
      aria-controls={controls}
      data-testid={testId}
      className={cn(
        'group/toggle gap-0.5 px-1 font-normal text-content-secondary pointer-coarse:h-11',
        className,
      )}
      onClick={onToggle}
    >
      <span className="underline decoration-content-secondary/55 underline-offset-3 group-hover/toggle:decoration-foreground">
        {open ? openLabel : label}
      </span>
      <ChevronDown
        aria-hidden="true"
        className={cn(
          'transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
          open && 'rotate-180',
        )}
      />
    </Button>
  );
}

export function NoticeDetailToggle({
  open,
  controls,
  onToggle,
  className,
}: {
  open: boolean;
  controls: string;
  onToggle: () => void;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <DisclosureToggle
      label={t('详情')}
      open={open}
      controls={controls}
      onToggle={onToggle}
      testId="failure-marker-detail"
      {...(className !== undefined ? { className } : {})}
    />
  );
}

export function RawError({
  id,
  text,
  testId,
  lines = [],
}: {
  id: string;
  text: string;
  testId: string;
  lines?: string[];
}) {
  const { t } = useI18n();
  const copy = useCopyWithToast();
  return (
    <span
      id={id}
      data-testid={testId}
      className="relative mt-1 block rounded-(--radius-control) bg-card py-2 pr-9 pl-2.5 text-left font-mono text-caption whitespace-pre-wrap text-content-secondary shadow-(--edge-ring) select-text [overflow-wrap:anywhere]"
    >
      {lines.map((line) => (
        <span key={line} className="mb-1.5 block font-sans text-ui text-foreground">
          {line}
        </span>
      ))}
      {text}
      <IconTooltip
        label={t('复制原始错误')}
        trigger={
          <Button
            variant="ghost"
            size="icon-xs"
            className="absolute top-1 right-1 text-content-secondary pointer-coarse:size-11"
            aria-label={t('复制原始错误')}
            onClick={() => copy(text)}
          />
        }
      >
        <Copy className="size-4" />
      </IconTooltip>
    </span>
  );
}

export type NoticeTone = 'neutral' | 'waiting' | 'danger';

const TONE_INK: Record<NoticeTone, string> = {
  neutral: 'text-content-secondary',
  waiting: 'text-(--accent-text)',
  danger: 'text-destructive',
};

const DEFAULT_ICON: Record<NoticeTone, ComponentType<SVGProps<SVGSVGElement>> | null> = {
  neutral: null,
  waiting: Clock,
  danger: CircleAlert,
};

// A notice's action (`详情`, a quiet fix): its underline already marks it, so hover and press change its ink and paint
// no plate behind it (`hover:bg-transparent` opts out of the shared press rules in styles/app.css).
export const NOTICE_ACTION_CLS =
  'h-6 flex-none px-1.5 font-normal text-content-secondary underline decoration-content-secondary/55 underline-offset-3 hover:bg-transparent hover:text-foreground hover:decoration-foreground active:text-foreground pointer-coarse:h-11';

export const NOTICE_LINE_PLAIN_CLS =
  'flex min-h-6 min-w-0 items-center gap-2 text-left font-sans text-ui tabular-nums text-(--text-secondary)';

export function splitBlockedNotice(text: string): { label: string; info?: string } {
  for (const sep of ['——', ' — ', '. ']) {
    const at = text.indexOf(sep);
    if (at <= 0) continue;
    const label = text.slice(0, at).trim();
    const info = text.slice(at + sep.length).trim();
    if (label !== '' && info !== '') return { label, info };
  }
  return { label: text };
}

export function NoticeLine({
  label,
  children,
  testId,
  detail,
  detailTestId,
  info,
  onKeyDown,
  tone = 'neutral',
  layout = 'separator',
  waiting = false,
  icon,
  actions,
  className,
  contentClassName,
  ...rest
}: {
  label?: ReactNode;
  children?: ReactNode;
  testId?: string | undefined;
  detail?: NoticeDetail | undefined;
  detailTestId?: string | undefined;
  info?: string | undefined;
  onKeyDown?: ComponentProps<'div'>['onKeyDown'] | undefined;
  tone?: NoticeTone;
  layout?: 'plain' | 'separator';
  waiting?: boolean;
  icon?: ComponentType<SVGProps<SVGSVGElement>> | null;
  actions?: ReactNode;
  className?: string;
  contentClassName?: string;
} & Omit<ComponentProps<'div'>, 'children' | 'className' | 'onKeyDown' | 'role'>) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const Icon = icon === undefined ? DEFAULT_ICON[tone] : icon;
  const detailToggle = detail !== undefined && (
    <NoticeDetailToggle
      open={open}
      controls={detailId}
      onToggle={() => setOpen((value) => !value)}
      className="h-6 flex-none text-ui hover:text-foreground"
    />
  );
  const infoTip = info !== undefined && <InfoTip info={info} />;
  const body =
    layout === 'separator' ? (
      <Marker
        variant="separator"
        role={waiting ? 'status' : 'note'}
        data-testid={testId}
        data-waiting={waiting ? '' : undefined}
        onKeyDown={onKeyDown}
        className={cn('gap-1.5 text-ui text-content-secondary', className)}
        {...rest}
      >
        <span className="flex min-w-0 flex-initial flex-wrap items-center justify-center gap-x-1.5">
          <span className="flex min-w-0 items-center gap-1.5">
            {Icon !== null && (
              <MarkerIcon className={TONE_INK[tone]}>
                <Icon />
              </MarkerIcon>
            )}
            <MarkerContent
              data-testid="failure-marker-label"
              className={cn(
                'text-pretty tabular-nums group-data-[variant=separator]/marker:flex-initial',
                contentClassName,
              )}
            >
              {label ?? children}
            </MarkerContent>
            {infoTip}
            {detailToggle}
          </span>
          {actions !== undefined && actions !== null && actions !== false && (
            <span className="flex flex-none items-center gap-1.5">{actions}</span>
          )}
        </span>
      </Marker>
    ) : (
      <div
        role={waiting ? 'status' : undefined}
        data-testid={testId}
        data-waiting={waiting ? '' : undefined}
        className={cn(NOTICE_LINE_PLAIN_CLS, className)}
        {...rest}
      >
        {Icon !== null && (
          <Icon aria-hidden="true" className={cn('size-4 flex-none', TONE_INK[tone])} />
        )}
        <span
          data-testid="failure-marker-label"
          className={cn('max-w-[68ch] min-w-0 [overflow-wrap:anywhere]', contentClassName)}
        >
          {label ?? children}
        </span>
        {infoTip}
        {detailToggle}
        {actions}
      </div>
    );
  return (
    <div>
      {body}
      {detail !== undefined && (
        <Disclosure open={open}>
          <RawError
            id={detailId}
            text={detail.raw}
            lines={detail.lines}
            testId={detailTestId ?? 'fail-raw-error'}
          />
        </Disclosure>
      )}
    </div>
  );
}
