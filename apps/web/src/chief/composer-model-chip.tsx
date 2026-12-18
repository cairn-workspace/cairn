import type { ConversationModel } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, ChevronsUpDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { type ModelControl, useModelCatalog } from '../api/conversation-model.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuItem } from '../components/menu-keys.js';
import { ModelBrowser, useBrowserNav } from '../components/model-browser.js';
import { ModelIdentity } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { FOCUS_RING_INSET } from '../lib/focus-ring.js';
import {
  chosenRef,
  conversationProviders,
  isOut,
  modelNameOf,
  needsModelSource,
  optionOf,
  outReason,
} from './model-pane-data.js';
import { PaneFooter } from './model-pane-footer.js';

const SHEET_CLS =
  'top-auto bottom-0 left-0 flex max-h-4/5 w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-(--radius-sheet) rounded-b-none p-0 sm:max-w-none data-open:slide-in-from-bottom data-open:zoom-in-100 data-closed:slide-out-to-bottom data-closed:zoom-out-100';

const HEAD_MODEL_BTN_CLS =
  'h-7 max-w-44 min-w-0 flex-none cursor-pointer gap-1.5 rounded-full bg-(--hover-1) px-2 text-caption font-normal text-foreground hover:bg-(--menu-hover) aria-expanded:bg-(--menu-hover) pointer-coarse:h-8';

type MarkMode = false | true | 'compact';

// The picker opens from a labelled value row (the drawer's 高级 → 模型) or the model's mark alone (a task's head) as a
// popover beside it, or on a phone as the bottom sheet, from that row or from the composer's + menu.
type PickerFace =
  | { sheet: true; row: ModelRow | null; mark: MarkMode; pill?: false }
  | { sheet: false; row: ModelRow | null; mark: MarkMode; pill?: boolean };

function ModelPicker({
  control,
  model,
  open,
  onOpenChange,
  face: { sheet, row, mark, pill = false },
}: {
  control: ModelControl;
  model: ConversationModel;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  face: PickerFace;
}) {
  const { t } = useI18n();
  const { options, favorites, loading } = useModelCatalog();
  const nav = useBrowserNav();
  const name = modelNameOf(model.next, options) ?? t('跟随项目默认');
  const current = optionOf(model.next, options);
  const modelMark = (className: string) => (
    <ModelIdentity
      mark
      model={model.next ?? { modelId: '' }}
      options={options}
      markClassName={className}
    />
  );
  const outNow = current !== undefined && isOut(model, current);
  const label = t('这个对话的模型：{model}', { model: name });
  const change = (next: boolean, details?: { reason: string; cancel: () => void }) => {
    if (!next && details?.reason === 'escape-key' && nav.escape()) {
      details.cancel();
      return;
    }
    if (!next) nav.reset();
    onOpenChange(next);
  };
  const panes = (
    <>
      <ModelBrowser
        key={loading ? 'loading' : 'ready'}
        providers={conversationProviders({ model, options, favorites, t, now: Date.now() })}
        nav={nav}
        label={t('模型')}
        loading={loading}
        sheet={sheet}
        head={{
          label: t('跟随项目默认'),
          detail: modelNameOf(model.projectDefault, options),
          selected: model.choice === null,
          onPick: () => {
            control.choose(null);
            change(false);
          },
          testId: 'model-follow',
        }}
        onPick={(option) => {
          control.choose(chosenRef(option, favorites));
          change(false);
        }}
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
      {modelMark('size-4')}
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
  const chipFace = (
    <>
      {outNow && (
        <span
          data-testid="composer-model-out"
          className="size-1.5 flex-none rounded-full bg-(--waiting-ink)"
        >
          <span className="sr-only">{outReason(model, t, Date.now())}</span>
        </span>
      )}
      {modelMark('size-3.5')}
      <span
        className={cn('min-w-0 truncate', mark === 'compact' && 'hidden @[40rem]/task-view:inline')}
      >
        {name}
      </span>
      <ChevronsUpDown
        aria-hidden
        className={cn(
          'size-3.5 flex-none text-content-secondary',
          mark === 'compact' && 'hidden @[24rem]/task-view:block',
        )}
        strokeWidth={1.75}
      />
    </>
  );
  const chipBtnClass = cn(
    HEAD_MODEL_BTN_CLS,
    mark === 'compact' && 'gap-1 px-1.5 @[40rem]/task-view:gap-1.5 @[40rem]/task-view:px-2',
  );
  if (sheet) {
    return (
      <Dialog open={open} onOpenChange={change}>
        {row !== null ? (
          <DialogTrigger
            data-slot="drawer-row"
            data-testid="composer-model-chip"
            aria-label={label}
            className={row.className}
          >
            {rowFace(row)}
          </DialogTrigger>
        ) : mark !== false ? (
          <DialogTrigger
            data-testid="composer-model-chip"
            aria-label={label}
            render={<Button variant="ghost" size="sm" className={chipBtnClass} />}
          >
            {chipFace}
          </DialogTrigger>
        ) : null}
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
      data-pill-zone="model"
      aria-label={label}
      title={name}
      className={cn(
        FOCUS_RING_INSET,
        'relative z-1 inline-flex h-6 max-w-[min(26rem,100%)] min-w-0 cursor-pointer items-center gap-1.5 rounded-full border-0 bg-transparent pl-2 pr-2.5 text-caption font-medium text-content-secondary select-none hover:bg-transparent hover:text-foreground dark:hover:bg-transparent aria-expanded:bg-transparent aria-expanded:text-foreground pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-full pointer-coarse:before:min-h-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2',
      )}
    >
      {outNow && (
        <span
          data-testid="composer-model-out"
          className="size-1.5 flex-none rounded-full bg-(--waiting-ink)"
        >
          <span className="sr-only">{outReason(model, t, Date.now())}</span>
        </span>
      )}
      {modelMark('size-3.5 flex-none')}
      <span className="min-w-0 truncate" title={name}>
        {name}
      </span>
      {model.fromNextTurn && (
        <span
          data-testid="composer-model-next-turn"
          className="flex-none rounded-(--radius-tile) bg-(--menu-hover) px-1.5 text-caption"
        >
          {t('下一轮起')}
        </span>
      )}
    </PopoverTrigger>
  ) : row === null ? (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <PopoverTrigger
          data-testid="composer-model-chip"
          render={<Button variant="ghost" size="sm" className={chipBtnClass} />}
        />
      }
    >
      {chipFace}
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
        align="end"
        sideOffset={pill ? 10 : 6}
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
  }: { row?: ModelRow | null; mark?: MarkMode; pill?: boolean } = {},
): { chip: ReactNode; menuRow: ReactNode; open: boolean } {
  const { t } = useI18n();
  const needsCatalog = control !== null && (narrow || row !== null || mark !== false || pill);
  const { options, ready } = useModelCatalog(needsCatalog);
  const [open, setOpen] = useState(false);
  if (control === null) return { chip: null, menuRow: null, open: false };
  const model = control.model;
  // With no model to pick, the caller's own row says where to connect one (home-c's 模型 row links to Settings).
  if (needsModelSource(control, options, ready) || model === null)
    return { chip: null, menuRow: null, open: false };
  const picker = (face: PickerFace) => (
    <ModelPicker control={control} model={model} open={open} onOpenChange={setOpen} face={face} />
  );
  if (!narrow)
    return {
      chip:
        row === null && mark === false && !pill ? null : picker({ sheet: false, row, mark, pill }),
      menuRow: null,
      open,
    };
  return {
    chip: picker({ sheet: true, row, mark }),
    menuRow: (
      <KeyedMenuItem
        shortcut="M"
        data-testid="composer-model-row"
        onClick={() => window.setTimeout(() => setOpen(true), 0)}
      >
        <ModelIdentity
          mark
          model={model.next ?? { modelId: '' }}
          options={options}
          markClassName="size-5"
        />
        <span className="flex-none">{t('模型')}</span>
        <span className={cn('ml-auto min-w-0 truncate text-ui text-(--text-secondary)')}>
          {modelNameOf(model.next, options) ?? t('跟随项目默认')}
        </span>
        <ChevronRight aria-hidden className="size-4 flex-none text-(--text-secondary)" />
      </KeyedMenuItem>
    ),
    open,
  };
}
