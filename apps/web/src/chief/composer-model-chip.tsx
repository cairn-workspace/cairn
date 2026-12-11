import type { ConversationModel } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, ChevronsUpDown, Key } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link } from 'react-router';
import { type ModelControl, useModelCatalog } from '../api/conversation-model.js';
import { IconTooltip, PANE_ICON_BTN } from '../components/icon-tooltip.js';
import { KeyedMenuItem } from '../components/menu-keys.js';
import { modelMarkFor } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { settingsHref } from '../settings/settings-href.js';
import { isOut, modelNameOf, needsModelSource, optionOf, outReason } from './model-pane-data.js';
import { ModelPanes, type PaneColumn, PaneFooter } from './model-panes.js';

const CHIP_CLS =
  'flex h-7 max-w-72 min-w-0 cursor-pointer items-center gap-1.5 rounded-(--radius-control) border-0 bg-transparent px-2 text-ui text-(--text-secondary) outline-none hover:bg-(--menu-hover) hover:text-foreground focus-visible:ring-2 focus-visible:ring-(--focus-ring) aria-expanded:bg-(--menu-hover) aria-expanded:text-foreground';

const SHEET_CLS =
  'top-auto bottom-0 left-0 flex max-h-4/5 w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-(--radius-sheet) rounded-b-none p-0 sm:max-w-none data-open:slide-in-from-bottom data-open:zoom-in-100 data-closed:slide-out-to-bottom data-closed:zoom-out-100';

function ModelPicker({
  control,
  model,
  open,
  onOpenChange,
  sheet,
  glyph,
  row,
}: {
  control: ModelControl;
  model: ConversationModel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  sheet: boolean;
  glyph: boolean;
  row: ModelRow | null;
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
        locked={control.locked !== undefined}
        onChoose={(choice) => {
          control.choose(choice);
          change(false);
        }}
      />
      <PaneFooter locked={control.locked} />
    </>
  );
  const face = (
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
          className="flex-none rounded-(--radius-compact) bg-(--menu-hover) px-1.5 text-caption"
        >
          {t('下一轮起')}
        </span>
      )}
    </>
  );
  // A value row (the drawer's 高级 → 模型): the whole row opens the picker in place, as a popover beside it or, on a
  // phone, as the bottom sheet; its value ends in the up/down chevron every value row carries.
  const rowFace = row !== null && (
    <>
      <span className="flex-none">{row.label}</span>
      <span className="flex min-w-0 items-center gap-1.5 text-content-secondary">
        {face}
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
            {rowFace}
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
  const content = (
    <PopoverContent
      side={glyph || row !== null ? 'bottom' : 'top'}
      align="end"
      sideOffset={6}
      collisionPadding={16}
      data-testid="composer-model-picker"
      aria-label={label}
      className="max-h-(--available-height) w-130 max-w-(--available-width) gap-0 overflow-hidden p-0"
    >
      {panes}
    </PopoverContent>
  );
  if (glyph) {
    return (
      <Popover open={open} onOpenChange={change}>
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
        {content}
      </Popover>
    );
  }
  if (row !== null) {
    return (
      <Popover open={open} onOpenChange={change}>
        <PopoverTrigger
          data-slot="drawer-row"
          data-testid="composer-model-chip"
          aria-label={label}
          className={row.className}
        >
          {rowFace}
        </PopoverTrigger>
        {content}
      </Popover>
    );
  }
  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger
        data-testid="composer-model-chip"
        aria-label={label}
        render={<Button variant="ghost" size="sm" />}
        className={CHIP_CLS}
      >
        {face}
      </PopoverTrigger>
      {content}
    </Popover>
  );
}

/** A labelled list row the picker's trigger fills instead of the chip: the row's label and its row classes. */
export interface ModelRow {
  label: string;
  className: string;
}

/**
 * The model chip and, on a phone, the + menu's 模型 row for `control`. `glyph` draws the chip as the model's mark
 * alone, its name in the tooltip, for a head row too narrow for the name; `row` draws it as a labelled value row.
 */
export function useComposerModel(
  control: ModelControl | null,
  narrow: boolean,
  { glyph = false, row = null }: { glyph?: boolean; row?: ModelRow | null } = {},
): { chip: ReactNode; menuRow: ReactNode } {
  const { t } = useI18n();
  const { options, ready } = useModelCatalog();
  const [open, setOpen] = useState(false);
  if (control === null) return { chip: null, menuRow: null };
  const model = control.model;
  if (needsModelSource(control, options, ready) || model === null) {
    const connect = (
      <Link
        to={settingsHref('routing')}
        data-testid="composer-model-chip"
        data-state="no-model"
        className={CHIP_CLS}
      >
        <Key aria-hidden className="size-4 flex-none" />
        {t('接入模型来源')}
      </Link>
    );
    return narrow ? { chip: null, menuRow: null } : { chip: connect, menuRow: null };
  }
  const picker = (
    <ModelPicker
      control={control}
      model={model}
      open={open}
      onOpenChange={setOpen}
      sheet={narrow}
      glyph={glyph && !narrow}
      row={row}
    />
  );
  if (!narrow) return { chip: picker, menuRow: null };
  const Mark = modelMarkFor(
    optionOf(model.next, options) ?? {
      runtime: model.next?.provider ?? '',
      modelId: model.next?.modelId ?? '',
    },
  );
  return {
    chip: picker,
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
