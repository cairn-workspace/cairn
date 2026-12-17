import { Combobox } from '@base-ui/react/combobox';
import { cn } from 'cn';
import { CheckIcon, ChevronDownIcon } from 'lucide-react';
import { type ReactElement, type ReactNode, useState } from 'react';
import { useI18n } from '../i18n/provider.js';
import { SEARCH_INPUT_CLS, SearchField } from './ui/search-field.js';

export interface PickOption {
  value: string;
  label: string;
  icon?: ReactNode;
  detail?: string;
  note?: string;
  group?: string;
  groupLabel?: string;
  disabled?: boolean;
  keywords?: string;
  uncounted?: boolean;
}

interface PickGroup {
  value: string;
  label: string;
  items: PickOption[];
}

export const FILTER_THRESHOLD = 10;

// A picker's trigger reads as a Select trigger (data-slot="select-trigger" picks up the same face in styles/app.css).
export const PICKER_TRIGGER_CLS =
  "relative flex h-8 w-fit min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-(--radius-control) border-0 border-transparent bg-tonal py-0 pr-2 pl-3 text-ui font-normal text-foreground whitespace-nowrap transition-colors outline-none select-none hover:bg-(--menu-hover) aria-expanded:bg-(--menu-hover) disabled:cursor-not-allowed disabled:opacity-50 dark:bg-tonal dark:hover:bg-(--menu-hover) pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

export const PICKER_TRIGGER_GHOST_CLS =
  "relative flex h-8 w-fit min-w-0 cursor-pointer items-center justify-between gap-1.5 rounded-(--radius-control) border-0 border-transparent bg-transparent py-0 pr-2 pl-3 text-ui font-normal text-foreground whitespace-nowrap transition-colors outline-none select-none hover:bg-(--menu-hover) aria-expanded:bg-(--menu-hover) disabled:cursor-not-allowed disabled:opacity-50 dark:bg-transparent dark:hover:bg-(--menu-hover) pointer-coarse:before:absolute pointer-coarse:before:inset-x-0 pointer-coarse:before:top-1/2 pointer-coarse:before:h-11 pointer-coarse:before:-translate-y-1/2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const fold = (text: string) => text.toLowerCase().replace(/[\s\-_.()（）·/]/g, '');

export function matchesQuery(option: PickOption, query: string): boolean {
  const words = query.split(/\s+/).map(fold).filter(Boolean);
  const hay = [option.label, option.detail, option.groupLabel ?? option.group, option.keywords]
    .filter((part): part is string => part !== undefined)
    .map(fold);
  return words.every((word) => hay.some((part) => part.includes(word)));
}

export function pickCount(options: readonly PickOption[]): number {
  return options.filter((option) => option.uncounted !== true).length;
}

function Marked({ text, query }: { text: string; query: string }) {
  const lower = text.toLowerCase();
  const hit = new Array<boolean>(text.length).fill(false);
  for (const word of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const at = lower.indexOf(word);
    if (at >= 0) hit.fill(true, at, at + word.length);
  }
  const parts: { text: string; bold: boolean }[] = [];
  for (let i = 0; i < text.length; i++) {
    const last = parts.at(-1);
    if (last !== undefined && last.bold === hit[i]) last.text += text[i];
    else parts.push({ text: text[i] ?? '', bold: hit[i] === true });
  }
  return (
    <>
      {parts.map((part, i) =>
        part.bold ? (
          <b key={i} className="font-semibold">
            {part.text}
          </b>
        ) : (
          part.text
        ),
      )}
    </>
  );
}

function grouped(options: readonly PickOption[]): PickGroup[] {
  const groups = new Map<string, PickGroup>();
  for (const option of options) {
    const key = option.group ?? '';
    const group = groups.get(key) ?? {
      value: key,
      label: option.groupLabel ?? key,
      items: [],
    };
    group.items.push(option);
    groups.set(key, group);
  }
  return [...groups.values()];
}

export function FilterPicker({
  options,
  value,
  onPick,
  label,
  placeholder,
  noun,
  countLabel,
  open,
  onOpenChange,
  alwaysFilter = false,
  filterLabel,
  emptyText,
  loading = false,
  header,
  footer,
  popupTestId,
  trigger,
  triggerClassName,
  triggerContent,
  triggerId,
  triggerTestId,
  disabled = false,
  popupClassName,
  rowClassName,
  align = 'start',
  variant = 'tonal',
}: {
  options: readonly PickOption[];
  value: string | null;
  onPick: (value: string) => void;
  label: string;
  placeholder: string;
  noun: string;
  countLabel: (count: number) => string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  alwaysFilter?: boolean;
  filterLabel?: string;
  emptyText?: string;
  loading?: boolean;
  header?: ReactNode;
  footer?: ReactNode;
  popupTestId?: string;
  trigger?: ReactElement;
  triggerClassName?: string;
  triggerContent?: ReactNode;
  triggerId?: string;
  triggerTestId?: string;
  disabled?: boolean;
  popupClassName?: string;
  rowClassName?: string;
  align?: 'start' | 'end';
  variant?: 'tonal' | 'ghost';
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const filterable = alwaysFilter || options.length > FILTER_THRESHOLD;
  const typed = query.trim();
  const groups = grouped(options);
  const shown = typed === '' ? groups : grouped(options.filter((o) => matchesQuery(o, typed)));
  const count = shown.reduce((sum, group) => sum + group.items.length, 0);
  const tally = pickCount(typed === '' ? options : options.filter((o) => matchesQuery(o, typed)));
  const picked = options.find((option) => option.value === value) ?? null;
  // A picker always answers when it opens: an empty list says so instead of drawing an empty popup.
  const hasEmptyCopy = !loading && (typed !== '' || options.length === 0);
  const hasBody = count > 0 || hasEmptyCopy;
  // The filter is drawn once it has something to show; before that the caret waits in it unseen.
  const fieldShown = alwaysFilter || (filterable && typed !== '');
  return (
    <Combobox.Root<PickOption>
      items={groups}
      filteredItems={shown}
      filter={null}
      value={picked}
      disabled={disabled}
      autoHighlight
      {...(open === undefined ? {} : { open })}
      itemToStringLabel={(option) => option.label}
      isItemEqualToValue={(a, b) => a.value === b.value}
      inputValue={query}
      onInputValueChange={(next) => setQuery(filterable ? next : '')}
      onOpenChange={(nextOpen, details) => {
        if (!nextOpen && details.reason === 'escape-key' && query !== '') {
          details.cancel();
          setQuery('');
          return;
        }
        if (!nextOpen) setQuery('');
        onOpenChange?.(nextOpen);
      }}
      onValueChange={(next) => {
        if (next !== null && next.value !== value) onPick(next.value);
      }}
    >
      <Combobox.Trigger
        id={triggerId}
        data-testid={triggerTestId}
        data-slot={trigger === undefined ? 'select-trigger' : undefined}
        aria-label={label}
        {...(trigger === undefined ? {} : { render: trigger })}
        className={
          trigger === undefined
            ? cn(
                variant === 'ghost' ? PICKER_TRIGGER_GHOST_CLS : PICKER_TRIGGER_CLS,
                triggerClassName,
              )
            : triggerClassName
        }
      >
        {trigger === undefined ? (
          <>
            <span
              data-slot="select-value"
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {triggerContent ?? (
                <>
                  {picked?.icon !== undefined && (
                    <span className="flex size-4 flex-none items-center justify-center">
                      {picked.icon}
                    </span>
                  )}
                  <span className="max-w-full flex-none truncate">{picked?.label ?? ''}</span>
                  {picked?.detail !== undefined && (
                    <span className="min-w-0 truncate text-ui text-content-secondary">
                      {picked.detail}
                    </span>
                  )}
                </>
              )}
            </span>
            <ChevronDownIcon aria-hidden className="size-4 text-content-secondary" />
          </>
        ) : (
          triggerContent
        )}
      </Combobox.Trigger>
      <Combobox.Portal>
        <Combobox.Positioner
          side="bottom"
          align={align}
          sideOffset={6}
          collisionPadding={16}
          className="isolate z-(--z-popover)"
        >
          <Combobox.Popup
            data-slot="select-content"
            data-filter-picker=""
            data-testid={popupTestId}
            aria-label={label}
            className={cn(
              'flex max-h-(--available-height) w-80 min-w-(--anchor-width) flex-col max-sm:w-89 bg-popover text-popover-foreground outline-none',
              popupClassName,
            )}
          >
            {header !== undefined && (
              <div className="-mx-1 -mt-1 flex flex-none items-center justify-between gap-2 border-b border-border px-3 py-2 text-caption text-content-secondary">
                {header}
              </div>
            )}
            <SearchField
              head
              data-slot="picker-filter"
              concealed={fieldShown ? undefined : filterable ? 'fine' : 'always'}
              className={
                fieldShown
                  ? cn('mb-1', !hasBody && 'mb-0')
                  : cn(filterable && 'pointer-coarse:mb-1')
              }
              trailing={
                filterable && !loading ? (
                  <span className="flex-none text-caption text-content-secondary">
                    {countLabel(tally)}
                  </span>
                ) : undefined
              }
            >
              <Combobox.Input
                placeholder={placeholder}
                aria-label={filterLabel ?? t('筛选{noun}', { noun })}
                readOnly={!filterable}
                className={SEARCH_INPUT_CLS}
              />
            </SearchField>
            <Combobox.Empty>
              {hasEmptyCopy && (
                <p className="m-0 px-3 py-5 text-center text-ui text-content-secondary">
                  {emptyText ??
                    (typed !== ''
                      ? t('没有匹配「{query}」的{noun}', { query: typed, noun })
                      : t('暂无可选的{noun}', { noun }))}
                </p>
              )}
            </Combobox.Empty>
            <Combobox.List className="max-h-96 min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-py-1 outline-none empty:hidden">
              {(group: PickGroup) => (
                <Combobox.Group key={group.value} items={group.items}>
                  {group.label !== '' && typed === '' && (
                    <Combobox.GroupLabel
                      data-slot="select-label"
                      className="px-2.5 pt-2 pb-1 text-caption font-medium text-content-secondary first:pt-1"
                    >
                      {group.label}
                    </Combobox.GroupLabel>
                  )}
                  <Combobox.Collection>
                    {(option: PickOption) => (
                      <Combobox.Item
                        key={option.value}
                        value={option}
                        disabled={option.disabled}
                        data-slot="select-item"
                        className={cn(
                          'relative flex w-full cursor-default items-center outline-hidden select-none pointer-coarse:min-h-11',
                          rowClassName,
                        )}
                      >
                        {option.icon !== undefined && (
                          <span className="flex size-4 flex-none items-center justify-center">
                            {option.icon}
                          </span>
                        )}
                        <span className="min-w-0 flex-1 truncate">
                          <Marked text={option.label} query={typed} />
                        </span>
                        {option.note !== undefined ? (
                          <span className="max-w-48 flex-none truncate text-ui text-content-secondary">
                            {option.note}
                          </span>
                        ) : (
                          option.detail !== undefined &&
                          (typed !== '' || option.group === undefined) && (
                            <span className="max-w-40 flex-none truncate text-ui text-content-secondary">
                              <Marked text={option.detail} query={typed} />
                            </span>
                          )
                        )}
                        <Combobox.ItemIndicator
                          render={
                            <span className="pointer-events-none absolute right-2.5 flex size-4 items-center justify-center" />
                          }
                        >
                          <CheckIcon aria-hidden className="size-4" />
                        </Combobox.ItemIndicator>
                      </Combobox.Item>
                    )}
                  </Combobox.Collection>
                </Combobox.Group>
              )}
            </Combobox.List>
            {footer !== undefined ? (
              <div
                className={cn(
                  '-mx-1 -mb-1 flex flex-none flex-col gap-1 px-3 py-2 text-caption text-content-secondary',
                  hasBody && 'mt-1 border-t border-border-subtle',
                )}
              >
                {footer}
              </div>
            ) : (
              filterable &&
              (!alwaysFilter || typed !== '') && (
                <div className="-mx-1 -mb-1 mt-1 flex h-9 flex-none items-center justify-between gap-2 border-t border-border-subtle px-3 text-caption text-content-secondary pointer-coarse:hidden">
                  {typed === '' ? (
                    <>
                      <span>{t('输入可筛选')}</span>
                      <span>{countLabel(tally)}</span>
                    </>
                  ) : (
                    <>
                      <span className="flex items-center gap-2">
                        {count > 0 && (
                          <>
                            <span>{t('↑↓ 选择')}</span>
                            <span>{t('↵ 确认')}</span>
                          </>
                        )}
                      </span>
                      <span>{t('Esc 清空')}</span>
                    </>
                  )}
                </div>
              )
            )}
          </Combobox.Popup>
        </Combobox.Positioner>
      </Combobox.Portal>
    </Combobox.Root>
  );
}
