import type { ConversationModel } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, ChevronsUpDown } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { type ModelControl, useModelCatalog } from '../api/conversation-model.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuItem } from '../components/menu-keys.js';
import { ModelBrowser, useBrowserNav } from '../components/model-browser.js';
import { ModelIdentity, SourceMark } from '../components/model-identity.js';
import { DOUBAO_PROVIDER } from '../components/model-select-core.js';
import { Button } from '../components/ui/button.js';
import { Dialog, DialogContent, DialogTitle, DialogTrigger } from '../components/ui/dialog.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { FOCUS_RING_INSET } from '../lib/focus-ring.js';
import { ThinkingLevelSelect } from '../resources/thinking-level-select.js';
import { settingsHref } from '../settings/settings-href.js';
import {
  chosenRef,
  conversationCatalog,
  isOut,
  modelNameOf,
  needsModelSource,
  optionOf,
  outReason,
} from './model-pane-data.js';
import { PaneFooter } from './model-pane-footer.js';

const PILL_BASE_CLS =
  'relative z-1 inline-flex h-6 max-w-full min-w-0 shrink cursor-pointer items-center rounded-full border-0 bg-transparent text-caption font-medium text-content-secondary select-none hover:bg-transparent hover:text-foreground dark:hover:bg-transparent aria-expanded:bg-transparent aria-expanded:text-foreground pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-full pointer-coarse:before:min-h-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2';

const SHEET_CLS =
  'top-auto bottom-0 left-0 flex max-h-4/5 w-full max-w-none translate-x-0 translate-y-0 flex-col gap-0 overflow-hidden rounded-t-(--radius-sheet) rounded-b-none p-0 sm:max-w-none data-open:slide-in-from-bottom data-open:zoom-in-100 data-closed:slide-out-to-bottom data-closed:zoom-out-100';

const HEAD_MODEL_BTN_CLS =
  'h-7 max-w-44 min-w-0 flex-none cursor-pointer gap-1.5 rounded-full bg-(--hover-1) px-2 text-caption font-normal text-foreground hover:bg-(--menu-hover) aria-expanded:bg-(--menu-hover) pointer-coarse:h-8';

type MarkMode = false | true | 'compact';

type PickerFace =
  | { sheet: true; mark: MarkMode; pill?: false }
  | { sheet: false; mark: MarkMode; pill?: boolean };

function ModelPicker({
  control,
  model,
  open,
  onOpenChange,
  face: { sheet, mark, pill = false },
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
  const selected = optionOf(model.choice, options);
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
        catalog={conversationCatalog({ model, options, favorites, t, now: Date.now() })}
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
          if (option !== selected || option.provider !== DOUBAO_PROVIDER) {
            control.choose(chosenRef(option, favorites));
          }
          change(false);
        }}
      />
      {selected?.provider === DOUBAO_PROVIDER && (
        <div className="flex min-w-0 flex-none items-center gap-2 border-t border-border px-3 py-1 text-ui">
          <SourceMark provider={selected.provider} />
          <span className="min-w-0 flex-1 truncate">{selected.modelName}</span>
          <ThinkingLevelSelect
            label={t('{model} 的思考强度', { model: selected.modelName })}
            className="w-auto"
            levels={selected.thinkingLevels}
            resolvesTo={selected.thinkingDefault}
            value={model.choice?.thinkingLevel ?? null}
            onChange={(thinkingLevel) => {
              control.choose({
                provider: selected.provider,
                modelId: selected.modelId,
                thinkingLevel,
              });
              change(false);
            }}
          />
        </div>
      )}
      <PaneFooter onLeave={() => change(false)} />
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
          mark === 'compact' && 'hidden @[40rem]/task-view:block',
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
        {mark !== false ? (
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
  const trigger = pill ? (
    <PopoverTrigger
      data-testid="composer-model-pill"
      data-pill-zone="model"
      aria-label={label}
      title={name}
      className={cn(
        FOCUS_RING_INSET,
        PILL_BASE_CLS,
        outNow
          ? 'gap-1 px-1.5 @[26rem]/composer:gap-1.5 @[26rem]/composer:pl-2 @[26rem]/composer:pr-2.5'
          : 'w-6 justify-center gap-0 px-0 @[26rem]/composer:w-auto @[26rem]/composer:justify-start @[26rem]/composer:gap-1.5 @[26rem]/composer:pl-2 @[26rem]/composer:pr-2.5',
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
      <span className="hidden min-w-0 truncate @[26rem]/composer:inline" title={name}>
        {name}
      </span>
      {model.fromNextTurn && (
        <span
          data-testid="composer-model-next-turn"
          className="hidden flex-none rounded-(--radius-tile) bg-(--menu-hover) px-1.5 text-caption @[32rem]/composer:inline"
        >
          {t('下一轮起')}
        </span>
      )}
    </PopoverTrigger>
  ) : (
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

export function useComposerModel(
  control: ModelControl | null,
  narrow: boolean,
  { mark = false, pill = false }: { mark?: MarkMode; pill?: boolean } = {},
): { chip: ReactNode; menuRow: ReactNode; open: boolean } {
  const { t } = useI18n();
  const needsCatalog = control !== null && (narrow || mark !== false || pill);
  const navigate = useNavigate();
  const { options, ready } = useModelCatalog(needsCatalog);
  const [open, setOpen] = useState(false);
  if (control === null) return { chip: null, menuRow: null, open: false };
  const model = control.model;
  if (needsModelSource(control, options, ready) || model === null) {
    const sourceMissing = control.noModel || (ready && options.length === 0);
    if (!sourceMissing || (!pill && !narrow)) return { chip: null, menuRow: null, open: false };
    if (narrow) {
      return {
        chip: null,
        menuRow: (
          <KeyedMenuItem
            shortcut="M"
            data-testid="composer-model-source"
            onClick={() => navigate(settingsHref('routing'))}
          >
            <span className="flex-none">{t('接入模型来源')}</span>
            <ChevronRight
              aria-hidden
              className="ml-auto size-4 flex-none text-(--text-secondary)"
            />
          </KeyedMenuItem>
        ),
        open: false,
      };
    }
    return {
      chip: (
        <Link
          to={settingsHref('routing')}
          data-testid="composer-model-source"
          data-pill-zone="model"
          className={cn(FOCUS_RING_INSET, PILL_BASE_CLS, 'gap-1.5 pl-2 pr-2.5 no-underline')}
        >
          <span className="min-w-0 truncate">{t('接入模型来源')}</span>
        </Link>
      ),
      menuRow: null,
      open: false,
    };
  }
  const picker = (face: PickerFace) => (
    <ModelPicker control={control} model={model} open={open} onOpenChange={setOpen} face={face} />
  );
  if (!narrow)
    return {
      chip: mark === false && !pill ? null : picker({ sheet: false, mark, pill }),
      menuRow: null,
      open,
    };
  return {
    chip: picker({ sheet: true, mark }),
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
