import { cn } from 'cn';
import { GitPullRequest } from 'lucide-react';
import type { ReactNode } from 'react';
import type { StoneTone } from '../../../src/components/tone.js';
import { Button } from '../../../src/components/ui/button.js';
import { Checkbox } from '../../../src/components/ui/checkbox.js';
import { useI18n } from '../../../src/i18n/provider.js';

const TONE_LABEL: Record<StoneTone, string> = {
  waiting: '等你处理',
  failed: '失败',
  review: '等你审阅',
  working: '进行中',
  idle: '空闲',
  resolved: '已完成',
};

export interface ThreadRowProps {
  title: string;
  reason: ReactNode;
  tone: StoneTone;
  pr?: number;
  age?: string;
  selected?: boolean;
  onSelectedChange?: (next: boolean) => void;
  onOpen?: () => void;
  menu?: ReactNode;
  flush?: boolean;
}

export function ThreadRow({
  title,
  reason,
  tone,
  pr,
  age,
  selected = false,
  onSelectedChange,
  onOpen,
  menu,
  flush = false,
}: ThreadRowProps) {
  const { t } = useI18n();
  const quietTitle = tone === 'idle' || tone === 'resolved';
  return (
    <div
      data-slot="thread-row"
      data-tone={tone}
      data-selected={selected ? '' : undefined}
      className={cn(
        'group/row relative flex items-start gap-2 rounded-(--radius-control) py-1.75 pr-2.5 hover:bg-(--menu-hover)',
        flush ? 'pl-2' : 'pl-8.5',
        selected && 'bg-(--menu-hover)',
      )}
    >
      {onSelectedChange != null && (
        <span
          className={cn(
            'absolute top-2.25 left-2 hidden group-focus-within/row:flex group-hover/row:flex',
            selected && 'flex',
          )}
        >
          <Checkbox
            checked={selected}
            aria-label={t('选择 {title}', { title })}
            onCheckedChange={(next) => onSelectedChange(next)}
          />
        </span>
      )}
      <Button
        variant="ghost"
        onClick={onOpen}
        className="h-auto min-w-0 flex-1 flex-col items-stretch gap-0.5 p-0 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
      >
        <span className="flex min-w-0 items-center gap-1.5">
          <span
            className={cn(
              'min-w-0 truncate text-ui',
              quietTitle ? 'text-content-secondary' : 'text-foreground',
            )}
          >
            {title}
          </span>
          {pr != null && (
            <span className="inline-flex flex-none items-center gap-0.5 text-ui text-content-secondary tabular-nums">
              <GitPullRequest className="size-4" />#{pr}
            </span>
          )}
        </span>
        <span className="truncate text-ui text-content-secondary">{reason}</span>
        <span className="sr-only">{t(TONE_LABEL[tone])}</span>
      </Button>
      <span
        className={cn(
          'flex-none pt-px text-ui text-content-secondary tabular-nums',
          menu != null && 'group-focus-within/row:invisible group-hover/row:invisible',
        )}
      >
        {age}
      </span>
      {menu != null && (
        <span className="absolute top-1.5 right-1.5 hidden items-center group-focus-within/row:flex group-hover/row:flex">
          {menu}
        </span>
      )}
    </div>
  );
}
