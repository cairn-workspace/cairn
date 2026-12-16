import { cn } from 'cn';
import { Button } from '../components/ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import type { ChiefContextUsage } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import type { OarContextBreakdown } from '../oar/api.js';

export const MOCK_CONTEXT_PERCENT = 5;
export const CONTEXT_PERCENT_SHOW_THRESHOLD = 75;

export const METER_BTN_CLS =
  'h-7 w-auto gap-1.5 px-1.5 pointer-coarse:h-11 cursor-default rounded-(--radius-control) text-caption font-normal tabular-nums text-(--text-secondary) hover:bg-(--menu-hover) hover:text-(--text-secondary) dark:hover:bg-(--menu-hover) dark:hover:text-(--text-secondary)';

const METER_PILL_BTN_CLS =
  'h-6 min-w-6 w-auto pointer-coarse:h-11 cursor-default rounded-full px-1.5 text-caption font-normal tabular-nums text-(--text-secondary) hover:bg-(--menu-hover) hover:text-foreground dark:hover:bg-(--menu-hover) dark:hover:text-foreground';

const VIEW = 24;
const STROKE = 3;
const RADIUS = (VIEW - STROKE) / 2;
const CX = VIEW / 2;
const CY = VIEW / 2;
const NEAR_COMPACTION = 0.9;

export function clampContextPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.round(value)));
}

export function contextPercentOf(
  context: { tokens: number; contextWindow: number } | null | undefined,
): number | null {
  if (
    context == null ||
    !Number.isFinite(context.tokens) ||
    !Number.isFinite(context.contextWindow) ||
    context.contextWindow <= 0
  ) {
    return null;
  }
  return clampContextPercent((100 * context.tokens) / context.contextWindow);
}

export type ContextMeterReading = ChiefContextUsage;

export function formatContextTokens(n: number): string {
  if (n < 1000) return String(Math.round(n));
  const fraction = n >= 10_000 && n < 1_000_000 ? 0 : 1;
  return new Intl.NumberFormat('en', {
    notation: 'compact',
    maximumFractionDigits: fraction,
  }).format(n);
}

export function contextNearCompaction(context: ContextMeterReading | null): boolean {
  return context?.compactAt !== undefined && context.tokens >= context.compactAt * NEAR_COMPACTION;
}

export function shouldShowContextPercent(
  context: ContextMeterReading | null,
  loading: boolean,
): boolean {
  if (loading || context === null) return false;
  const percent = contextPercentOf(context);
  if (percent === null) return false;
  return percent >= CONTEXT_PERCENT_SHOW_THRESHOLD || contextNearCompaction(context);
}

export function contextMeterLines(t: TFunc, context: ContextMeterReading | null): string[] {
  if (context == null) return [t('上下文（示意）')];
  const lines = [
    t('上下文 {used} / {window}', {
      used: formatContextTokens(context.tokens),
      window: formatContextTokens(context.contextWindow),
    }),
  ];
  if (context.compactAt !== undefined) {
    lines.push(
      contextNearCompaction(context)
        ? t('再用 {left} 就自动压缩', {
            left: formatContextTokens(Math.max(0, context.compactAt - context.tokens)),
          })
        : t('{at} 时自动压缩', { at: formatContextTokens(context.compactAt) }),
    );
  }
  return lines;
}

export function ContextMeterGlyph({
  filled,
  compactShare,
  near = false,
}: {
  filled: number;
  compactShare?: number | undefined;
  near?: boolean;
}) {
  const tick =
    compactShare === undefined || compactShare <= 0 || compactShare >= 1
      ? null
      : compactShare * Math.PI * 2 - Math.PI / 2;
  return (
    <svg viewBox={`0 0 ${VIEW} ${VIEW}`} aria-hidden="true" className="size-3.5">
      <circle
        cx={CX}
        cy={CY}
        r={RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth={STROKE}
        opacity={0.28}
      />
      {clampContextPercent(filled) > 0 && (
        <circle
          data-slot="context-arc"
          cx={CX}
          cy={CY}
          r={RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth={STROKE}
          strokeLinecap="round"
          pathLength={100}
          style={{ strokeDasharray: `${clampContextPercent(filled)} 100` }}
          transform={`rotate(-90 ${CX} ${CY})`}
          className={cn(
            'grow-arc',
            (near || filled >= CONTEXT_PERCENT_SHOW_THRESHOLD) && 'text-(--waiting-ink)',
          )}
        />
      )}
      {tick !== null && (
        <line
          data-compact-tick=""
          x1={CX + (RADIUS - 3.2) * Math.cos(tick)}
          y1={CY + (RADIUS - 3.2) * Math.sin(tick)}
          x2={CX + (RADIUS + 3.2) * Math.cos(tick)}
          y2={CY + (RADIUS + 3.2) * Math.sin(tick)}
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
        />
      )}
    </svg>
  );
}

export function contextGlyphProps(context: ContextMeterReading | null, filled: number) {
  return {
    filled,
    compactShare:
      context?.compactAt === undefined ? undefined : context.compactAt / context.contextWindow,
    near: contextNearCompaction(context),
  };
}

export function ContextMeterPanel({
  context,
  breakdown = null,
  onCompact,
  compacting = false,
  className,
}: {
  context: ContextMeterReading;
  breakdown?: OarContextBreakdown | null;
  onCompact?: (() => void) | undefined;
  compacting?: boolean | undefined;
  className?: string;
}) {
  const { t } = useI18n();
  const near = contextNearCompaction(context);
  const fill = Math.min(100, (100 * context.tokens) / context.contextWindow);
  const tick =
    context.compactAt === undefined
      ? null
      : Math.min(100, (100 * context.compactAt) / context.contextWindow);
  return (
    <section
      data-testid="context-panel"
      aria-label={t('上下文')}
      className={cn('flex min-w-0 flex-col text-ui', className)}
    >
      <div className="flex items-baseline justify-between gap-4 font-medium text-foreground">
        <h3 className="m-0 text-ui font-medium">{t('上下文')}</h3>
        <span data-testid="context-panel-reading" className="tabular-nums">
          {`${formatContextTokens(context.tokens)} / ${formatContextTokens(context.contextWindow)}`}
        </span>
      </div>
      <div
        aria-hidden="true"
        className="relative mt-1.5 mb-2 h-1.5 overflow-hidden rounded-full bg-(--menu-hover) shadow-(--edge-ring)"
      >
        <div
          className={cn(
            'absolute inset-y-0 left-0 w-full origin-left rounded-full transition-transform duration-(--dur-enter) ease-(--ease-out-strong)',
            near ? 'bg-foreground' : 'bg-content-secondary',
          )}
          style={{ transform: `scaleX(${fill / 100})` }}
        />
        {tick !== null && (
          <div
            data-compact-tick=""
            className="absolute -top-1 -bottom-1 w-0.5 -translate-x-1/2 rounded-full bg-foreground"
            style={{ left: `${tick}%` }}
          />
        )}
      </div>
      {context.compactAt !== undefined && (
        <dl className="m-0 flex flex-col gap-1.5">
          <div
            data-testid="context-panel-compact"
            className="flex items-baseline justify-between gap-4"
          >
            <dt className="text-content-secondary">{t('自动压缩')}</dt>
            <dd className="m-0 whitespace-nowrap text-foreground tabular-nums">
              {near
                ? t('{at} · 还剩 {left}', {
                    at: formatContextTokens(context.compactAt),
                    left: formatContextTokens(Math.max(0, context.compactAt - context.tokens)),
                  })
                : formatContextTokens(context.compactAt)}
            </dd>
          </div>
        </dl>
      )}
      {breakdown !== null && breakdown.categories.length > 0 && (
        <dl
          data-testid="context-panel-breakdown"
          className="mt-2.5 flex flex-col gap-1 border-t border-(--hairline) pt-2 text-caption"
        >
          {breakdown.categories.map((cat) => (
            <div key={cat.name} className="flex items-baseline justify-between gap-3">
              <dt className="truncate text-content-secondary">{cat.name}</dt>
              <dd className="m-0 whitespace-nowrap text-foreground tabular-nums">
                {formatContextTokens(cat.tokens)}
              </dd>
            </div>
          ))}
        </dl>
      )}
      {onCompact !== undefined && (
        <div className="mt-2.5 flex justify-end border-t border-(--hairline) pt-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid="context-panel-compact-btn"
            disabled={compacting}
            onClick={onCompact}
            className="h-6 cursor-pointer px-2 text-caption font-normal text-(--text-secondary) hover:bg-(--menu-hover) hover:text-foreground"
          >
            {compacting ? t('压缩中…') : t('压缩上下文')}
          </Button>
        </div>
      )}
    </section>
  );
}

export type ContextMeterRingProps = {
  context?: ContextMeterReading | null;
  running?: boolean;
  loading?: boolean;
  inPill?: boolean;
  breakdown?: OarContextBreakdown | null;
  onLoadBreakdown?: (() => void) | undefined;
  onCompact?: (() => void) | undefined;
  compacting?: boolean | undefined;
};

export function ContextMeterRing({
  context = null,
  loading = false,
  inPill = false,
  breakdown = null,
  onLoadBreakdown,
  onCompact,
  compacting = false,
}: ContextMeterRingProps) {
  const { t } = useI18n();
  const filled = contextPercentOf(context) ?? MOCK_CONTEXT_PERCENT;
  const near = contextNearCompaction(context);
  const showPercent = shouldShowContextPercent(context, loading);
  const lines = loading ? [t('正在加载用量…')] : contextMeterLines(t, context);
  const openable = !loading && context != null;
  const trigger = (
    <Button
      variant="ghost"
      size="icon"
      type="button"
      aria-label={lines.join(', ')}
      aria-busy={loading}
      data-testid="composer-context-meter"
      data-mock={context == null ? '' : undefined}
      data-percent={filled}
      data-show-percent={showPercent ? 'true' : 'false'}
      className={cn(
        inPill ? METER_PILL_BTN_CLS : METER_BTN_CLS,
        showPercent && 'gap-1 px-2',
        openable && 'cursor-pointer aria-expanded:bg-(--menu-hover)',
      )}
    />
  );
  const glyph = (
    <>
      <ContextMeterGlyph
        key={loading || context == null ? 'pending' : 'read'}
        {...contextGlyphProps(context, loading ? 0 : filled)}
      />
      {showPercent && (
        <span
          data-testid="composer-context-percent"
          className={cn(
            'text-caption font-medium tabular-nums',
            near ? 'text-(--waiting-ink)' : 'text-foreground',
          )}
        >
          {filled}%
        </span>
      )}
    </>
  );
  const tip = (
    <TooltipContent side="top" sideOffset={8} className="flex-col items-start gap-0.5">
      {lines.map((line, index) => (
        <span key={line} className={index === 0 ? undefined : 'opacity-80'}>
          {line}
        </span>
      ))}
    </TooltipContent>
  );
  if (!openable) {
    return (
      <Tooltip>
        <TooltipTrigger render={trigger}>{glyph}</TooltipTrigger>
        {tip}
      </Tooltip>
    );
  }
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) onLoadBreakdown?.();
      }}
    >
      <Tooltip>
        <TooltipTrigger render={<PopoverTrigger render={trigger} />}>{glyph}</TooltipTrigger>
        {tip}
      </Tooltip>
      <PopoverContent
        data-usage-popover="true"
        side="top"
        align="end"
        sideOffset={8}
        collisionPadding={16}
        className="w-65 p-3.5"
      >
        <ContextMeterPanel
          context={context}
          breakdown={breakdown}
          onCompact={onCompact}
          compacting={compacting}
        />
      </PopoverContent>
    </Popover>
  );
}

export function ContextMeterLine({ context = null, loading = false }: ContextMeterRingProps) {
  const { t } = useI18n();
  const filled = contextPercentOf(context) ?? MOCK_CONTEXT_PERCENT;
  if (!loading && context != null) {
    return (
      <div data-testid="composer-context-meter" data-percent={filled} aria-busy={false}>
        <ContextMeterPanel context={context} className="px-2.5 py-2" />
      </div>
    );
  }
  const lines = loading ? [t('正在加载用量…')] : contextMeterLines(t, context);
  return (
    <div
      data-testid="composer-context-meter"
      aria-busy={loading}
      data-mock={context == null ? '' : undefined}
      data-percent={filled}
      className="flex h-8 items-center gap-2 px-2.5 text-ui tabular-nums text-content-secondary"
    >
      <ContextMeterGlyph filled={loading ? 0 : filled} />
      {lines.join(' · ')}
    </div>
  );
}
