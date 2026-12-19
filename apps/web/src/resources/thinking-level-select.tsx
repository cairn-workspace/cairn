import type { ThinkingLevel } from '@cairn/shared';
import { cn } from 'cn';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '../components/ui/select.js';
import type { ModelOption } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

const DEFAULT_LEVEL = 'default';

type TFunc = ReturnType<typeof useI18n>['t'];

const THINKING_LEVEL_COPY: Readonly<Record<string, string>> = {
  off: '关',
  none: '关',
  minimal: '极低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
};

function translateRawLevel(level: string, t: TFunc): string {
  const copyKey = THINKING_LEVEL_COPY[level.toLowerCase()];
  if (copyKey !== undefined) return t(copyKey);
  return level.charAt(0).toUpperCase() + level.slice(1);
}

export function thinkingLevelLabel(
  level: string,
  resolvesTo: ThinkingLevel | undefined,
  t: TFunc,
): string {
  if (level !== DEFAULT_LEVEL) return translateRawLevel(level, t);
  if (resolvesTo === undefined) return t('默认');
  return t('默认（{level}）', { level: translateRawLevel(resolvesTo, t) });
}

export function hasThinkingLevelChoices(
  levels: readonly ThinkingLevel[] | undefined,
  resolvesTo: ThinkingLevel | undefined,
): boolean {
  return new Set<string>([resolvesTo ?? DEFAULT_LEVEL, ...(levels ?? [])]).size >= 2;
}

export function ThinkingLevelSelect({
  levels,
  resolvesTo,
  value,
  onChange,
  label,
  className,
  disabled = false,
}: {
  levels: readonly ThinkingLevel[] | undefined;
  resolvesTo: ThinkingLevel | undefined;
  value: string | null;
  onChange: (level: ThinkingLevel | null) => void;
  label: string;
  className: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  const offered = levels ?? [];
  if (!hasThinkingLevelChoices(offered, resolvesTo)) return null;
  const nameOf = (level: string) => thinkingLevelLabel(level, resolvesTo, t);
  const shown = offered.find((level) => level === value) ?? DEFAULT_LEVEL;
  return (
    <Select
      value={shown}
      disabled={disabled}
      onValueChange={(next) => {
        if (next === null) return;
        onChange(offered.find((level) => level === next) ?? null);
      }}
    >
      <SelectTrigger
        variant="ghost"
        aria-label={label}
        className={cn('w-auto flex-none shadow-none', className)}
      >
        <SelectValue>
          <span className="text-content-secondary">{t('思考')}</span>
          {nameOf(shown)}
        </SelectValue>
      </SelectTrigger>
      <SelectContent>
        {[DEFAULT_LEVEL, ...offered].map((level) => (
          <SelectItem key={level} value={level}>
            {nameOf(level)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export type FixedThinking = 'unread' | 'unsettable' | 'runtime';

export function fixedThinkingOf(
  option: Pick<ModelOption, 'thinkingUnknown' | 'thinkingUnsettable'>,
): FixedThinking {
  if (option.thinkingUnsettable === true) return 'unsettable';
  return option.thinkingUnknown === true ? 'unread' : 'runtime';
}

export function ThinkingLevelControl({
  levels,
  resolvesTo,
  fixed,
  setBy,
  value,
  onChange,
  label,
  selectClassName,
  fixedClassName,
  disabled = false,
}: {
  levels: readonly ThinkingLevel[] | undefined;
  resolvesTo: ThinkingLevel | undefined;
  fixed: FixedThinking;
  setBy: string;
  value: string | null;
  onChange: (level: ThinkingLevel | null) => void;
  label: string;
  selectClassName: string;
  fixedClassName?: string;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  if (hasThinkingLevelChoices(levels, resolvesTo)) {
    return (
      <ThinkingLevelSelect
        levels={levels}
        resolvesTo={resolvesTo}
        value={value}
        onChange={onChange}
        label={label}
        className={selectClassName}
        disabled={disabled}
      />
    );
  }
  return (
    <span
      data-slot="thinking-level-fixed"
      className={cn(
        'flex min-h-8 min-w-0 items-center text-ui text-content-secondary',
        fixedClassName,
      )}
    >
      <span className="line-clamp-2">
        {fixed === 'unread'
          ? t('未读到强度档位')
          : fixed === 'unsettable'
            ? t('Cairn 暂不能选它的强度')
            : t('强度由 {runtime} 决定', { runtime: setBy })}
      </span>
    </span>
  );
}
