import { Archive, Ellipsis, FolderMinus, Pencil, Settings2 } from 'lucide-react';
import { type FormEvent, type ReactNode, useId, useState } from 'react';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { SIDEBAR_ROW_ACTION } from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';

const NAME_FORM = 'sidebar-name-form';

export const SIDEBAR_MENU_CLS = 'w-auto min-w-42 rounded-(--radius-popover) p-1.5';

export const SIDEBAR_MENU_ITEM_CLS =
  'h-6.75 gap-2 rounded-(--radius-menu-item) px-2.5 text-ui whitespace-nowrap focus:bg-(--sidebar-active) data-open:bg-(--sidebar-active) data-popup-open:bg-(--sidebar-active) [&_svg]:text-sidebar-ink [&_svg:not([class*=size-])]:size-5';

function _NameDialog({
  open,
  title,
  label,
  confirmLabel,
  initial,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  label: string;
  confirmLabel: string;
  initial: string;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(initial);
  const [pending, setPending] = useState(false);
  const fieldId = useId();
  const trimmed = name.trim();
  const close = () => {
    setName(initial);
    onClose();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (trimmed === '' || trimmed === initial || pending) return;
    setPending(true);
    try {
      await onSubmit(trimmed);
      setName(initial);
    } catch {
      return;
    } finally {
      setPending(false);
    }
  };
  return (
    <DialogShell
      title={title}
      open={open}
      onClose={close}
      size="s"
      footer={
        <>
          <Button variant="secondary" className={DIALOG_BUTTON} onClick={close}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={NAME_FORM}
            className={DIALOG_BUTTON}
            disabled={trimmed === '' || trimmed === initial || pending}
          >
            {confirmLabel}
          </Button>
        </>
      }
    >
      <form id={NAME_FORM} onSubmit={(event) => void submit(event)}>
        <div className="flex flex-col gap-2">
          <label htmlFor={fieldId} className="text-ui text-foreground">
            {label}
          </label>
          <Input
            id={fieldId}
            autoFocus
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      </form>
    </DialogShell>
  );
}

function RowMenuTrigger({ label, testId }: { label: string; testId?: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                data-testid={testId}
                className={SIDEBAR_ROW_ACTION}
                aria-label={label}
              />
            }
          >
            <Ellipsis />
          </DropdownMenuTrigger>
        }
      />
      <TooltipContent side="top" sideOffset={6}>
        {label}
      </TooltipContent>
    </Tooltip>
  );
}

function RowMenuContent({ children }: { children: ReactNode }) {
  return (
    <KeyedMenuContent
      side="bottom"
      align="start"
      alignOffset={-1}
      sideOffset={5}
      className={SIDEBAR_MENU_CLS}
    >
      {children}
    </KeyedMenuContent>
  );
}

// A project row's trailing `•••` (Rex's row control, C3): rename in place (C53), project settings and archive. Moving to a
// group stays in the drawer's 高级 tab.
export function SidebarProjectMenu({
  name,
  onRename,
  onSettings,
  onArchive,
}: {
  name: string;
  onRename: () => void;
  onSettings: () => void;
  onArchive: () => void;
}) {
  const { t } = useI18n();
  return (
    <DropdownMenu>
      <RowMenuTrigger label={t('{name} 的菜单', { name })} testId="sidebar-project-menu" />
      <RowMenuContent>
        <KeyedMenuItem shortcut="R" className={SIDEBAR_MENU_ITEM_CLS} onClick={onRename}>
          <Pencil />
          {t('重命名')}
        </KeyedMenuItem>
        <KeyedMenuItem shortcut="S" className={SIDEBAR_MENU_ITEM_CLS} onClick={onSettings}>
          <Settings2 />
          {t('项目设置')}
        </KeyedMenuItem>
        <DropdownMenuSeparator />
        <KeyedMenuItem shortcut="A" className={SIDEBAR_MENU_ITEM_CLS} onClick={onArchive}>
          <Archive />
          {t('归档')}
        </KeyedMenuItem>
      </RowMenuContent>
    </DropdownMenu>
  );
}

export function SidebarGroupMenu({
  name,
  onRename,
  onUngroup,
}: {
  name: string;
  onRename: () => void;
  onUngroup: () => void;
}) {
  const { t } = useI18n();
  return (
    <DropdownMenu>
      <RowMenuTrigger label={t('分组 {name} 的菜单', { name })} />
      <RowMenuContent>
        <KeyedMenuItem shortcut="R" className={SIDEBAR_MENU_ITEM_CLS} onClick={onRename}>
          <Pencil />
          {t('重命名分组')}
        </KeyedMenuItem>
        <DropdownMenuSeparator />
        <KeyedMenuItem shortcut="U" className={SIDEBAR_MENU_ITEM_CLS} onClick={onUngroup}>
          <FolderMinus />
          {t('解散分组')}
        </KeyedMenuItem>
      </RowMenuContent>
    </DropdownMenu>
  );
}
