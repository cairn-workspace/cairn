import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { cn } from 'cn';
import { FileText, Layers, Puzzle } from 'lucide-react';
import { type Ref, useEffect, useState } from 'react';
import { MachineIcon } from '../components/machine-label.js';
import { Button } from '../components/ui/button.js';
import { Empty } from '../components/ui/empty.js';
import { Popover } from '../components/ui/popover.js';
import { SeededAvatar } from '../components/ui/seeded-avatar.js';
import { useI18n } from '../i18n/provider.js';
import type { InlineCompletionRow } from './mention-token.js';

export interface MentionInlineProps {
  open: boolean;
  rows: InlineCompletionRow[];
  caret: number | null;
  query: string;
  highlight: number | null;
  onHover: (index: number) => void;
  onPick: (row: InlineCompletionRow) => void;
  listboxRef: Ref<HTMLDivElement>;
  listboxId: string;
}

function InlineKindIcon({ row }: { row: InlineCompletionRow }) {
  switch (row.kind) {
    case 'skill':
      return <Puzzle className="size-4" />;
    case 'project':
      return <Layers className="size-4" />;
    case 'machine':
      return <MachineIcon machine={row} className="size-4" />;
    case 'file':
      return <FileText className="size-4" />;
    case 'agent':
      return null;
  }
}

const INLINE_PANEL_CLS =
  'mention-inline w-120 max-w-(--anchor-width) max-h-62 overflow-auto rounded-(--radius-popover) bg-popover p-(--menu-pad) shadow-(--shadow-popover) outline-hidden origin-(--transform-origin) duration-100 ease-(--ease-out-expo) data-open:animate-in data-open:fade-in-0 data-open:zoom-in-98';

const INLINE_ROW_CLS =
  'mention-inline-row flex h-7 w-full cursor-pointer items-center justify-start gap-2 rounded-(--radius-menu-item) border-0 bg-transparent px-2.5 text-left text-ui font-normal text-foreground hover:bg-transparent hover:text-foreground focus:bg-transparent dark:hover:bg-transparent aria-expanded:bg-transparent';

export function MentionInline({
  open,
  rows,
  caret,
  query,
  highlight,
  onHover,
  onPick,
  listboxRef,
  listboxId,
}: MentionInlineProps) {
  const { t } = useI18n();
  const [anchorEl, setAnchorEl] = useState<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open || highlight == null) return;
    document.getElementById(`${listboxId}-opt-${highlight}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, highlight, listboxId]);
  if (!open) return null;
  return (
    <>
      <span
        ref={setAnchorEl}
        aria-hidden
        className="pointer-events-none absolute inset-x-0 top-0 h-0"
      />
      {anchorEl !== null && (
        <Popover open>
          <PopoverPrimitive.Portal container={anchorEl.parentElement ?? undefined}>
            <PopoverPrimitive.Positioner
              anchor={anchorEl}
              side="top"
              align="start"
              sideOffset={10}
              className="isolate z-40"
            >
              <PopoverPrimitive.Popup
                ref={listboxRef}
                initialFocus={false}
                finalFocus={false}
                id={listboxId}
                className={INLINE_PANEL_CLS}
                role="listbox"
                aria-label={t('提及')}
                data-slot="popover-content"
                data-caret={caret ?? ''}
              >
                {rows.length === 0 ? (
                  <Empty className="mention-inline-empty flex-none items-start justify-start px-3 py-2 text-left text-ui text-content-secondary">
                    {query === ''
                      ? t('没有可引用的对象')
                      : t('没有与"{query}"匹配的结果', { query: `@${query}` })}
                  </Empty>
                ) : (
                  rows.map((row, index) => (
                    <Button
                      key={`${row.kind}:${row.id}`}
                      id={`${listboxId}-opt-${index}`}
                      variant="ghost"
                      tabIndex={-1}
                      role="option"
                      aria-selected={index === highlight}
                      className={cn(
                        INLINE_ROW_CLS,
                        row.kind === 'machine' && 'h-auto min-h-7 py-1',
                        index === highlight &&
                          'mention-inline-row--active bg-(--menu-hover) hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)',
                      )}
                      onMouseDown={(event) => event.preventDefault()}
                      onMouseEnter={() => onHover(index)}
                      onClick={() => onPick(row)}
                    >
                      {row.kind === 'agent' ? (
                        <SeededAvatar
                          name={row.label}
                          fallback="/avatar-robot-1.svg"
                          className="size-4 flex-none"
                        />
                      ) : (
                        <span className="inline-flex size-4 flex-none items-center justify-center text-icon">
                          <InlineKindIcon row={row} />
                        </span>
                      )}
                      <span
                        className={`min-w-0 ${row.kind === 'machine' ? 'flex-1 whitespace-normal wrap-anywhere' : 'truncate'} ${row.subtitle != null ? 'max-w-2/3 flex-none' : ''}`}
                      >
                        {row.label}
                      </span>
                      {row.subtitle != null && (
                        <span className="min-w-0 truncate text-ui text-content-secondary">
                          {row.subtitle}
                        </span>
                      )}
                    </Button>
                  ))
                )}
              </PopoverPrimitive.Popup>
            </PopoverPrimitive.Positioner>
          </PopoverPrimitive.Portal>
        </Popover>
      )}
    </>
  );
}
