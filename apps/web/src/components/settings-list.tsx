import { cn } from 'cn';
import type { ComponentProps, ReactNode } from 'react';
import { createContext, useContext, useEffect, useId, useRef } from 'react';
import { FORM_CONTROL_CLS } from './form-layout.js';
import { InfoTip } from './info-tip.js';
import { Button } from './ui/button.js';
import { Card } from './ui/card.js';
import { DIALOG_BUTTON } from './ui/dialog-shell.js';
import { SelectTrigger } from './ui/select.js';

export const CARD_RADIUS_CLS = 'rounded-(--radius-card)';

// Every group title on a settings surface: the nav's group-heading voice, set off by space.
export const SETTINGS_SECTION_TITLE_CLS = 'm-0 text-caption font-medium text-content-secondary';

// Rex's grouped settings box: the sheet tinted one small step (--group), no edge, no rule between rows (V4, plan D3).
const SETTINGS_CARD_CLS = cn(
  'settings-card gap-0 overflow-visible bg-group py-0 ring-0',
  CARD_RADIUS_CLS,
);

export const SETTINGS_ROW_CLS =
  'settings-row flex min-h-13 items-center justify-between gap-4 px-4 py-1.5';

const SETTINGS_STATUS_CLS = 'text-ui text-balance text-content-secondary';

// A row whose control can fail validation (C34): its label lines up with the control's first line, since the control
// carries its reserved error line below it (`SettingsFieldSlot`).
export const SETTINGS_FIELD_ROW_CLS = 'items-start [&>span:first-child]:pt-1.5';

/**
 * A settings control with its error line reserved under it, aligned with the control: an error fills the line in place,
 * so it never moves the row or what follows (C34), and the line is an alert only while it holds one. Use it in a row
 * with `SETTINGS_FIELD_ROW_CLS`.
 */
export function SettingsFieldSlot({
  error,
  className,
  children,
}: {
  error: string | null;
  className?: string;
  children: ReactNode;
}) {
  return (
    <div className={cn('flex min-w-0 flex-col gap-1 max-sm:w-full', className)}>
      {children}
      <p
        role={error === null ? undefined : 'alert'}
        title={error ?? undefined}
        className="m-0 h-5 truncate text-ui text-destructive"
      >
        {error}
      </p>
    </div>
  );
}

export const SETTINGS_SELECT_TRIGGER_CLS = FORM_CONTROL_CLS;

export const SETTINGS_POPUP_TRIGGER_CLS =
  'relative h-7 gap-1 rounded-full border-0 bg-tonal py-0 pr-2 pl-3 text-ui font-normal text-foreground data-[size=sm]:rounded-full dark:bg-tonal dark:hover:bg-tonal pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2';

interface SettingsHeaderProps {
  avatar?: ReactNode;
  title: string;
  sub?: string;
  action?: ReactNode;
  editor?: ReactNode;
  className?: string;
  avatarClassName?: string;
  titleClassName?: string;
}

export function SettingsHeader({
  avatar,
  title,
  sub,
  action,
  editor,
  className,
  avatarClassName,
  titleClassName,
}: SettingsHeaderProps) {
  const rows = useContext(SettingsRowsContext);
  return (
    <div className={cn('flex min-h-14 items-center gap-4', !rows && 'px-1', className)}>
      {avatar != null && (
        <span
          className={cn(
            'flex size-14 flex-none overflow-hidden rounded-full bg-card ring-1 ring-foreground/8 [&_img]:block [&_img]:size-14',
            avatarClassName,
          )}
        >
          {avatar}
        </span>
      )}
      {editor ?? (
        <>
          <div className="flex min-w-0 flex-auto flex-col gap-0.5">
            <h2
              className={cn('m-0 truncate text-title font-title text-foreground', titleClassName)}
            >
              {title}
            </h2>
            {sub != null && <p className="m-0 text-ui text-content-secondary">{sub}</p>}
          </div>
          {action}
        </>
      )}
    </div>
  );
}

const SettingsFlatContext = createContext(false);

const SettingsRowsContext = createContext(false);

const SettingsMatchContext = createContext<string | null>(null);

export const SettingsMatchProvider = SettingsMatchContext.Provider;

const SETTINGS_ROWS_CLS = 'settings-card flex flex-col';

export function SettingsRows({ children }: { children: ReactNode }) {
  return <SettingsRowsContext.Provider value>{children}</SettingsRowsContext.Provider>;
}

export const SETTINGS_VALUE_COL_CLS = '@xl:w-56 @xl:flex-none justify-end';

const SETTINGS_FLAT_CLS =
  'rounded-none bg-transparent shadow-none ring-0 [&_.settings-row]:px-0 [&_.settings-flat-block]:px-0';

export function SettingsFlat({ children }: { children: ReactNode }) {
  return <SettingsFlatContext.Provider value>{children}</SettingsFlatContext.Provider>;
}

export function SettingsCard({ className, children }: { className?: string; children: ReactNode }) {
  const flat = useContext(SettingsFlatContext);
  const rows = useContext(SettingsRowsContext);
  if (rows) return <div className={cn(SETTINGS_ROWS_CLS, className)}>{children}</div>;
  return (
    <Card className={cn(SETTINGS_CARD_CLS, flat && SETTINGS_FLAT_CLS, className)}>{children}</Card>
  );
}

export function SettingsPanel({
  header,
  children,
  className,
}: {
  header?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <SettingsFlat>
      <div
        data-testid="settings-panel"
        className={cn(
          '@container flex min-w-0 flex-col overflow-hidden rounded-(--radius-card) bg-group',
          className,
        )}
      >
        {header != null && (
          <div className="flex min-h-11 flex-none items-center justify-between gap-3 px-4">
            {header}
          </div>
        )}
        {children}
      </div>
    </SettingsFlat>
  );
}

interface SettingsRowProps {
  label: string;
  status?: ReactNode;
  info?: string;
  testId?: string;
  dataStatus?: string;
  labelTestId?: string;
  icon?: ReactNode;
  className?: string;
  labelClassName?: string;
  statusClassName?: string;
  valueClassName?: string;
  children: ReactNode;
}

const SettingsRowLabelContext = createContext<string | null>(null);

export function SettingsSelectTrigger({
  'aria-label': ariaLabel,
  'aria-labelledby': ariaLabelledby,
  ...props
}: ComponentProps<typeof SelectTrigger>) {
  const labelId = useContext(SettingsRowLabelContext);
  const labelledby = ariaLabelledby ?? (ariaLabel == null ? (labelId ?? undefined) : undefined);
  return <SelectTrigger {...props} aria-label={ariaLabel} aria-labelledby={labelledby} />;
}

export function SettingsRow({
  label,
  status,
  info,
  testId,
  dataStatus,
  labelTestId,
  icon,
  className,
  labelClassName,
  statusClassName,
  valueClassName,
  children,
}: SettingsRowProps) {
  const withStatus = status != null;
  const flat = useContext(SettingsFlatContext);
  const rows = useContext(SettingsRowsContext);
  const matchLabel = useContext(SettingsMatchContext);
  const matched = matchLabel === label;
  const labelId = useId();
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (matched) rowRef.current?.scrollIntoView({ block: 'nearest' });
  }, [matched]);
  const labelColumn = (
    <span
      className={cn(
        'flex min-w-0 flex-col',
        withStatus && (icon == null ? 'max-w-3/5 flex-auto' : 'flex-auto'),
      )}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          id={labelId}
          data-testid={labelTestId}
          className={cn(
            'text-ui text-foreground',
            matched && 'underline decoration-(--focus-ring) decoration-wavy underline-offset-4',
            labelClassName,
          )}
        >
          {label}
        </span>
        {info !== undefined && <InfoTip info={info} />}
      </span>
      {withStatus && (
        <span data-settings-status="" className={cn(SETTINGS_STATUS_CLS, statusClassName)}>
          {status}
        </span>
      )}
    </span>
  );
  return (
    <div
      ref={rowRef}
      data-testid={testId}
      data-status={dataStatus}
      data-settings-label={label}
      data-match={matched ? '' : undefined}
      className={cn(
        SETTINGS_ROW_CLS,
        rows && 'relative isolate min-h-13.5 px-0 py-2',
        matched &&
          'before:absolute before:-inset-x-1 before:inset-y-1 before:-z-10 before:rounded-(--radius-control) before:bg-(--spot-soft)',
        className,
      )}
    >
      {icon == null ? (
        labelColumn
      ) : (
        <span
          className={cn('flex min-w-0 items-center gap-2', withStatus && 'max-w-3/5 flex-auto')}
        >
          {icon}
          {labelColumn}
        </span>
      )}
      <SettingsRowLabelContext.Provider value={labelId}>
        <span
          className={cn(
            'flex items-center gap-3 text-ui text-foreground',
            withStatus && 'min-w-0 flex-auto justify-end',
            flat && valueClassName === undefined && SETTINGS_VALUE_COL_CLS,
            valueClassName,
          )}
        >
          {children}
        </span>
      </SettingsRowLabelContext.Provider>
    </div>
  );
}

export function SettingsSection({
  title,
  info,
  action,
  className,
  testId,
  anchor,
  children,
}: {
  title: string;
  info?: string;
  action?: ReactNode;
  className?: string;
  testId?: string;
  anchor?: string;
  children: ReactNode;
}) {
  const flat = useContext(SettingsFlatContext);
  const rows = useContext(SettingsRowsContext);
  return (
    <section
      id={anchor}
      data-testid={testId}
      className={cn('flex flex-col', rows ? 'gap-3' : 'gap-2', className)}
    >
      <div
        className={cn(
          'flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-2',
          !flat && !rows && 'px-1',
        )}
      >
        <div className="flex min-w-0 items-center gap-1.5">
          <h2 className={cn(SETTINGS_SECTION_TITLE_CLS, 'truncate')}>{title}</h2>
          {info !== undefined && <InfoTip info={info} />}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

interface SettingsDangerZoneProps {
  label: string;
  actionLabel: string;
  onAction?: () => void;
  disabled?: boolean;
  className?: string;
}

export function SettingsDangerZone({
  label,
  actionLabel,
  onAction,
  disabled,
  className,
}: SettingsDangerZoneProps) {
  return (
    <SettingsCard className={className}>
      <SettingsRow label={label} className="[&>span:first-child]:max-w-none">
        <Button
          variant="destructive"
          className={DIALOG_BUTTON}
          disabled={disabled}
          onClick={onAction}
        >
          {actionLabel}
        </Button>
      </SettingsRow>
    </SettingsCard>
  );
}

export { SegmentedRadio as SettingsSegmented } from './segmented.js';
