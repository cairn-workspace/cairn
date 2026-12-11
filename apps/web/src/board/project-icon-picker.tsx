import {
  type PatchProjectBody,
  type ProjectColor,
  type ProjectIcon,
  searchProjectIcons,
} from '@cairn/shared';
import { cn } from 'cn';
import { Search } from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { PROJECT_ICON_COMPONENTS } from './project-icon-map.js';

const FOCUS = 'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

export interface ProjectIconPickerProps {
  icon: ProjectIcon | null | undefined;
  color: ProjectColor | null | undefined;
  onChange: (patch: Pick<PatchProjectBody, 'icon' | 'color'>) => void;
  trigger: ReactNode;
  triggerClassName?: string;
  disabled?: boolean;
  /** The trigger is a labelled drawer row (高级 → 图标): its label names it, so no tooltip, and it takes the row's
   * shared hover and press (`data-slot="drawer-row"`). */
  row?: boolean;
}

export function ProjectIconPicker({
  icon,
  color,
  onChange,
  trigger,
  triggerClassName,
  disabled = false,
  row = false,
}: ProjectIconPickerProps) {
  const { t } = useI18n();
  const [query, setQuery] = useState('');
  const shown = searchProjectIcons(query);
  const triggerCls = cn('block size-full cursor-pointer', FOCUS, triggerClassName);
  return (
    <Popover onOpenChange={() => setQuery('')}>
      {row ? (
        <PopoverTrigger
          disabled={disabled}
          data-slot="drawer-row"
          data-testid="project-icon-trigger"
          className={triggerCls}
        >
          {trigger}
        </PopoverTrigger>
      ) : (
        <IconTooltip
          label={t('更换项目图标')}
          side="bottom"
          trigger={
            <PopoverTrigger
              disabled={disabled}
              data-testid="project-icon-trigger"
              className={triggerCls}
            />
          }
        >
          {trigger}
        </IconTooltip>
      )}
      <PopoverContent
        align="start"
        sideOffset={8}
        data-testid="project-icon-picker"
        className="w-69 gap-0 rounded-xl p-1 pointer-coarse:w-72"
      >
        <div className="relative px-1.5 pt-1.5 pb-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3.5 size-4 -translate-y-1/2 text-content-secondary"
          />
          <Input
            aria-label={t('搜索图标')}
            placeholder={t('搜索图标')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            className="h-8 pl-8 pointer-coarse:h-11"
          />
        </div>
        <fieldset className="m-0 grid max-h-64 min-h-34 min-w-0 grid-cols-8 content-start gap-0 overflow-y-auto border-0 px-1.5 py-1 pointer-coarse:max-h-80 pointer-coarse:grid-cols-6">
          <legend className="sr-only">{t('图标')}</legend>
          {shown.map((name) => {
            const Icon = PROJECT_ICON_COMPONENTS[name];
            const selected = icon === name;
            return (
              <Button
                variant="ghost"
                key={name}
                type="button"
                aria-label={name}
                aria-pressed={selected}
                data-icon={name}
                onClick={() => onChange({ icon: name })}
                className={cn(
                  'grid size-8 h-8 min-w-0 cursor-pointer p-0 font-normal place-items-center pointer-coarse:size-11 rounded-(--radius-menu-item) text-content-secondary hover:bg-(--menu-hover) hover:text-foreground',
                  selected && 'bg-(--menu-hover) text-foreground',
                  FOCUS,
                )}
              >
                <Icon className="size-5" />
              </Button>
            );
          })}
          {shown.length === 0 && (
            <p className="col-span-full m-0 px-1 py-2 text-ui text-content-secondary">
              {t('没有匹配的图标')}
            </p>
          )}
        </fieldset>
        <div className="border-t border-border p-0.5">
          <Button
            variant="ghost"
            disabled={icon == null && color == null}
            onClick={() => onChange({ icon: null, color: null })}
            className="h-8 w-full justify-start px-2.5 pointer-coarse:h-11 text-ui font-normal text-foreground hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)"
          >
            {t('重置图标')}
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
