import type { ConversationModel } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronDown, ChevronRight, ChevronsUpDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { type ModelControl, useModelCatalog } from '../api/conversation-model.js';
import { IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { KeyedMenuItem } from '../components/menu-keys.js';
import { modelMarkFor } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { isOut, modelNameOf, needsModelSource, optionOf, outReason } from './model-pane-data.js';
import { ModelPanes, type PaneColumn, PaneFooter } from './model-panes.js';

const SHEET_CLS =
  'top-auto bottom-0 left-0 flex max-h-4/5 w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-(--radius-sheet) rounded-b-none p-0 sm:max-w-none data-open:slide-in-from-bottom data-open:zoom-in-100 data-closed:slide-out-to-bottom data-closed:zoom-out-100';

// The picker opens from a labelled value row (the drawer's 高级 → 模型) or the model's mark alone (a task's head) as a
// popover beside it, or on a phone as the bottom sheet, from that row or from the composer's + menu.
type PickerFace =
  | { sheet: true; row: ModelRow | null; pill?: false }
  | { sheet: false; row: ModelRow | null; pill?: boolean };

function ModelPicker({
  control,
  model,
  open,
  onOpenChange,
  face: { sheet, row, pill = false },
}: {
  control: ModelControl;
  model: ConversationModel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  face: PickerFace;
}) {
  const { t } = useI18n();
  const { options, favorites, loading } = useModelCatalog();
  const [column, setColumn] = useState<PaneColumn>('provider');
  const name = modelNameOf(model.next, options) ?? t('跟随项目默认');
  const current = optionOf(model.next, options);
  const Mark = modelMarkFor(
    current ?? { runtime: model.next?.provider ?? '', modelId: model.next?.modelId ?? '' },
  );
  const outNow = current !== undefined && isOut(model, current);
  const label = t('这个对话的模型：{model}', { model: name });
  const change = (next: boolean, details?: { reason: string; cancel: () => void }) => {
    if (!next && details?.reason === 'escape-key' && column === 'model') {
      details.cancel();
      setColumn('provider');
      return;
    }
    if (!next) setColumn('provider');
    onOpenChange(next);
  };
  const panes = (
    <>
      <ModelPanes
        key={loading ? 'loading' : 'ready'}
        model={model}
        options={options}
        favorites={favorites}
        loading={loading}
        column={column}
        onColumnChange={setColumn}
        sheet={sheet}
        onChoose={(choice) => {
          control.choose(choice);
          change(false);
        }}
        onLeave={() => change(false)}
      />
      <PaneFooter onLeave={() => change(false)} />
    </>
  );
  const value = (
    <>
      {outNow && (
        <span
          data-testid="composer-model-out"
          className="size-1.5 flex-none rounded-full bg-(--waiting-ink)"
        >
          <span className="sr-only">{outReason(model, t, Date.now())}</span>
        </span>
      )}
      <Mark aria-hidden className="size-4 flex-none" />
      <span className="min-w-0 truncate">{name}</span>
      {model.fromNextTurn && (
        <span
          data-testid="composer-model-next-turn"
          className="flex-none rounded-(--radius-tile) bg-(--menu-hover) px-1.5 text-caption"
        >
          {t('下一轮起')}
        </span>
      )}
    </>
  );
  // A value row: the whole row opens the picker; its value ends in the up/down chevron every value row carries.
  const rowFace = (row: ModelRow) => (
    <>
      <span className="flex-none">{row.label}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-content-secondary">
        {value}
        <ChevronsUpDown
          aria-hidden
          className="size-4 flex-none text-content-faint"
          strokeWidth={1.75}
        />
      </span>
    </>
  );
  if (sheet) {
    return (
      <Dialog open={open} onOpenChange={change}>
        {row !== null && (
          <DialogTrigger
            data-slot="drawer-row"
            data-testid="composer-model-chip"
            aria-label={label}
            className={row.className}
          >
            {rowFace(row)}
          </DialogTrigger>
        )}
        <DialogContent
          showCloseButton={false}
          data-testid="composer-model-picker"
          className={SHEET_CLS}
        >
          <DialogTitle className="sr-only">{label}</DialogTitle>
          <div aria-hidden className="mx-auto mt-2 mb-1 h-1 w-9 flex-none rounded-full bg-border" />
          {panes}
        </DialogContent>
      </Dialog>
    );
  }
  // With no row the trigger is the model's mark, named by its tooltip (C4).
  const trigger = pill ? (
    <PopoverTrigger
      data-testid="composer-model-pill"
      aria-label={label}
      className="inline-flex h-6.5 max-w-56 min-w-0 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent px-2 text-caption font-normal text-content-secondary transition-colors outline-none select-none hover:bg-(--menu-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-(--focus-ring) aria-expanded:bg-(--menu-hover) aria-expanded:text-foreground"
    >
      {outNow && (
        <span
          data-testid="composer-model-out"
          className="size-1.5 flex-none rounded-full bg-(--waiting-ink)"
        >
          <span className="sr-only">{outReason(model, t, Date.now())}</span>
        </span>
      )}
      <Mark aria-hidden className="size-3.5 flex-none" />
      <span className="min-w-0 truncate">{name}</span>
      {model.fromNextTurn && (
        <span
          data-testid="composer-model-next-turn"
          className="flex-none rounded-(--radius-tile) bg-(--menu-hover) px-1.5 text-caption"
        >
          {t('下一轮起')}
        </span>
      )}
      <ChevronDown aria-hidden className="size-3 flex-none opacity-70" />
    </PopoverTrigger>
  ) : row === null ? (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <PopoverTrigger
          data-testid="composer-model-chip"
          render={<Button variant="ghost" size="icon" className={PANE_ICON_BTN} />}
        />
      }
    >
      <Mark aria-hidden className="size-4" />
    </IconTooltip>
  ) : (
    <PopoverTrigger
      data-slot="drawer-row"
      data-testid="composer-model-chip"
      aria-label={label}
      className={row.className}
    >
      {rowFace(row)}
    </PopoverTrigger>
  );
  return (
    <Popover open={open} onOpenChange={change}>
      {trigger}
      <PopoverContent
        side={pill ? 'top' : 'bottom'}
        align={pill ? 'start' : 'end'}
        sideOffset={pill ? 8 : 6}
        collisionPadding={16}
        data-testid="composer-model-picker"
        aria-label={label}
        className="max-h-(--available-height) w-130 max-w-(--available-width) gap-0 overflow-hidden p-0"
      >
        {panes}
      </PopoverContent>
    </Popover>
  );
}

/** A labelled list row the picker's trigger fills instead of the chip: the row's label and its row classes. */
export interface ModelRow {
  label: string;
  className: string;
}

/**
 * The model picker for `control`: `row` draws its trigger as a labelled value row, `mark` as the model's mark alone; on
 * a phone the picker is the bottom sheet, opened from that row or from the + menu's 模型 row (`menuRow`).
 */
export function useComposerModel(
  control: ModelControl | null,
  narrow: boolean,
  {
    row = null,
    mark = false,
    pill = false,
  }: { row?: ModelRow | null; mark?: boolean; pill?: boolean } = {},
): { chip: ReactNode; menuRow: ReactNode } {
  const { t } = useI18n();
  const { options, ready } = useModelCatalog();
  const [open, setOpen] = useState(false);
  if (control === null) return { chip: null, menuRow: null };
  const model = control.model;
  // With no model to pick, the caller's own row says where to connect one (home-c's 模型 row links to Settings).
  if (needsModelSource(control, options, ready) || model === null)
    return { chip: null, menuRow: null };
  const picker = (face: PickerFace) => (
    <ModelPicker control={control} model={model} open={open} onOpenChange={setOpen} face={face} />
  );
  if (!narrow)
    return {
      chip: row === null && !mark && !pill ? null : picker({ sheet: false, row, pill }),
      menuRow: null,
    };
  const Mark = modelMarkFor(
    optionOf(model.next, options) ?? {
      runtime: model.next?.provider ?? '',
      modelId: model.next?.modelId ?? '',
    },
  );
  return {
    chip: picker({ sheet: true, row }),
    menuRow: (
      <KeyedMenuItem
        shortcut="M"
        data-testid="composer-model-row"
        onClick={() => window.setTimeout(() => setOpen(true), 0)}
      >
        <Mark aria-hidden className="size-5" />
        <span className="flex-none">{t('模型')}</span>
        <span className={cn('ml-auto min-w-0 truncate text-ui text-(--text-secondary)')}>
          {modelNameOf(model.next, options) ?? t('跟随项目默认')}
        </span>
        <ChevronRight aria-hidden className="size-4 flex-none text-(--text-secondary)" />
      </KeyedMenuItem>
    ),
  };
}
