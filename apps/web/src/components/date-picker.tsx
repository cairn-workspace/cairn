import { cn } from 'cn';
import { ChevronDownIcon, ChevronLeft, ChevronRight } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/provider.js';
import { PICKER_TRIGGER_CLS } from './filter-picker.js';
import { IconTooltip } from './icon-tooltip.js';
import { Button } from './ui/button.js';
import { Popover, PopoverContent, PopoverTrigger } from './ui/popover.js';

// A day is its calendar date, `YYYY-MM-DD`: no clock and no zone. The math runs on UTC midnights so no local
// offset can move a day.
const DAY_MS = 86_400_000;
const MONDAY = Date.UTC(2024, 0, 1);
const WEEKDAY_NAME: Intl.DateTimeFormatOptions = { weekday: 'long' };
const DAY_NAME: Intl.DateTimeFormatOptions = {
  year: 'numeric',
  month: 'long',
  day: 'numeric',
  weekday: 'long',
};

const toMs = (day: string) => {
  const [year = 1970, month = 1, date = 1] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date);
};
const toDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const addDays = (day: string, days: number) => toDay(toMs(day) + days * DAY_MS);
const weekdayIndex = (day: string) => (new Date(toMs(day)).getUTCDay() + 6) % 7;

function addMonths(day: string, months: number): string {
  const at = new Date(toMs(day));
  const first = Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + months, 1);
  const last = new Date(
    Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + months + 1, 0),
  ).getUTCDate();
  return toDay(first + (Math.min(at.getUTCDate(), last) - 1) * DAY_MS);
}

function monthWeeks(day: string): (string | null)[][] {
  const at = new Date(toMs(day));
  const first = toDay(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1));
  const length = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 0)).getUTCDate();
  const cells: (string | null)[] = [
    ...Array.from({ length: weekdayIndex(first) }, () => null),
    ...Array.from({ length }, (_, offset) => addDays(first, offset)),
  ];
  while (cells.length % 7 !== 0) cells.push(null);
  return Array.from({ length: cells.length / 7 }, (_, week) => cells.slice(week * 7, week * 7 + 7));
}

function format(locale: string, ms: number, options: Intl.DateTimeFormatOptions): string {
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', ...options }).format(ms);
}

/** The date a trigger shows: `12月12日 周六`, with the year only when it is not this year. */
export function dayLabel(day: string, today: string, locale: string): string {
  const ms = toMs(day);
  const date = format(locale, ms, {
    ...(day.slice(0, 4) === today.slice(0, 4) ? {} : { year: 'numeric' }),
    month: locale.startsWith('zh') ? 'long' : 'short',
    day: 'numeric',
  });
  const weekday = format(locale, ms, { weekday: 'short' });
  return locale.startsWith('zh') ? `${date} ${weekday}` : `${weekday} ${date}`;
}

/**
 * The app's own date field: a Select-looking trigger that opens a month calendar in a popover. Days before `today`
 * cannot be picked; the picked day is the pressed one, on the press plate. Arrow keys move a day or a week, Home and End go to the week's ends, Page Up and Page Down
 * change the month, Enter or Space picks.
 */
export function DatePicker({
  value,
  today,
  onChange,
  label,
  id,
  disabled = false,
  className,
}: {
  value: string;
  today: string;
  onChange: (day: string) => void;
  label: string;
  id?: string;
  disabled?: boolean;
  className?: string;
}) {
  const { t, locale } = useI18n();
  const tag = locale === 'zh' ? 'zh-CN' : 'en-GB';
  const [open, setOpen] = useState(false);
  const [focused, setFocused] = useState(value);
  const focusedRef = useRef<HTMLButtonElement>(null);
  const gridRef = useRef<HTMLTableElement>(null);
  const moved = useRef(false);
  useEffect(() => {
    if (!moved.current) return;
    moved.current = false;
    focusedRef.current?.focus();
  });
  const move = (day: string) => {
    moved.current = gridRef.current?.contains(document.activeElement) === true;
    setFocused(day);
  };
  const pick = (day: string) => {
    if (day < today) return;
    onChange(day);
    setOpen(false);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const step: Record<string, () => string> = {
      ArrowLeft: () => addDays(focused, -1),
      ArrowRight: () => addDays(focused, 1),
      ArrowUp: () => addDays(focused, -7),
      ArrowDown: () => addDays(focused, 7),
      Home: () => addDays(focused, -weekdayIndex(focused)),
      End: () => addDays(focused, 6 - weekdayIndex(focused)),
      PageUp: () => addMonths(focused, event.shiftKey ? -12 : -1),
      PageDown: () => addMonths(focused, event.shiftKey ? 12 : 1),
    };
    const next = step[event.key];
    if (next === undefined) return;
    event.preventDefault();
    move(next());
  };
  const weekdays = Array.from({ length: 7 }, (_, index) => MONDAY + index * DAY_MS);
  const monthTitle = format(tag, toMs(focused), { year: 'numeric', month: 'long' });
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setFocused(value);
        setOpen(next);
      }}
    >
      <PopoverTrigger
        id={id}
        disabled={disabled}
        aria-label={`${label}: ${dayLabel(value, today, tag)}`}
        data-slot="select-trigger"
        className={cn(PICKER_TRIGGER_CLS, 'tabular-nums', className)}
      >
        <span data-slot="select-value" className="min-w-0 flex-1 truncate text-left">
          {dayLabel(value, today, tag)}
        </span>
        <ChevronDownIcon aria-hidden className="size-4 text-content-secondary" />
      </PopoverTrigger>
      <PopoverContent
        align="end"
        sideOffset={6}
        initialFocus={focusedRef}
        aria-label={t('选择日期')}
        data-testid="date-picker"
        className="w-auto gap-2 p-3"
      >
        <div className="flex items-center justify-between gap-2 pl-1.5">
          <span aria-live="polite" className="text-ui font-medium text-foreground">
            {monthTitle}
          </span>
          <span className="flex items-center gap-1">
            <IconTooltip
              label={t('上个月')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-content-secondary"
                  onClick={() => setFocused(addMonths(focused, -1))}
                />
              }
            >
              <ChevronLeft aria-hidden className="size-4" strokeWidth={1.75} />
            </IconTooltip>
            <IconTooltip
              label={t('下个月')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-content-secondary"
                  onClick={() => setFocused(addMonths(focused, 1))}
                />
              }
            >
              <ChevronRight aria-hidden className="size-4" strokeWidth={1.75} />
            </IconTooltip>
          </span>
        </div>
        <table ref={gridRef} aria-label={monthTitle} className="border-collapse">
          <thead>
            <tr>
              {weekdays.map((ms) => (
                <th
                  key={ms}
                  scope="col"
                  aria-label={format(tag, ms, WEEKDAY_NAME)}
                  className="size-8 p-0 text-center text-caption font-medium text-content-secondary"
                >
                  {format(tag, ms, { weekday: 'narrow' })}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {monthWeeks(focused).map((week) => (
              <tr key={week.find((day) => day !== null) ?? ''}>
                {week.map((day, index) => {
                  if (day === null) return <td key={`blank-${index}`} className="size-8 p-0" />;
                  const selected = day === value;
                  const past = day < today;
                  return (
                    <td key={day} className="p-0">
                      <Button
                        ref={day === focused ? focusedRef : undefined}
                        variant="ghost"
                        size="icon"
                        tabIndex={day === focused ? 0 : -1}
                        aria-label={format(tag, toMs(day), DAY_NAME)}
                        aria-pressed={selected}
                        aria-current={day === today ? 'date' : undefined}
                        aria-disabled={past || undefined}
                        data-day={day}
                        className={cn(
                          'text-ui font-normal tabular-nums focus-visible:ring-3 focus-visible:ring-ring/50',
                          // The picked day is a toggled-on ghost button, the 15% press plate (app.css plates);
                          // a hovered day is the 8% hover plate, never the accent (V40).
                          selected && 'font-medium text-foreground',
                          day === today && 'font-semibold',
                          past && 'cursor-default text-content-faint hover:bg-transparent',
                        )}
                        onFocus={() => setFocused(day)}
                        onKeyDown={onKeyDown}
                        onClick={() => pick(day)}
                      >
                        {Number(day.slice(8))}
                      </Button>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
      </PopoverContent>
    </Popover>
  );
}
