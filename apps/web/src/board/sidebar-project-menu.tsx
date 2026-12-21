import type { PatchProjectBody, ProjectColor, ProjectIcon } from '@cairn/shared';
import {
  Archive,
  Check,
  Ellipsis,
  FolderMinus,
  FolderPlus,
  Folders,
  Image,
  Pencil,
  Settings2,
} from 'lucide-react';
import { type FormEvent, type ReactNode, type RefObject, useId, useRef, useState } from 'react';
import {
  KeyedMenuContent,
  KeyedMenuItem,
  KeyedMenuSubContent,
  KeyedMenuSubTrigger,
} from '../components/menu-keys.js';
import { SIDEBAR_ROW_ACTION } from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import { ProjectIconGrid } from './project-icon-picker.js';

const NAME_FORM = 'sidebar-name-form';

// The row ••• menu is a standard menu (pad, 32px rows, radius and highlight from the dropdown primitive, plan S8).
export const SIDEBAR_MENU_CLS = 'w-auto min-w-42';

export const SIDEBAR_MENU_ITEM_CLS = 'whitespace-nowrap';

function NameDialog({
  open,
  title,
  label,
  confirmLabel,
  initial,
  returnFocusTo,
  onClose,
  onSubmit,
}: {
  open: boolean;
  title: string;
  label: string;
  confirmLabel: string;
  initial: string;
  returnFocusTo?: HTMLElement;
  onClose: () => void;
  onSubmit: (name: string) => Promise<void> | void;
}) {
  const { t } = useI18n();
  const [name, setName] = useState(initial);
  const [pending, setPending] = useState(false);
  const fieldId = useId();
  const trimmed = name.trim();
  const close = () => {
    if (pending) return;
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
      busy={pending}
      returnFocusTo={returnFocusTo}
      size="s"
      footer={
        <>
          <Button variant="secondary" className={DIALOG_BUTTON} onClick={close} disabled={pending}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={NAME_FORM}
            className={DIALOG_BUTTON}
            disabled={trimmed === '' || trimmed === initial || pending}
          >
            {pending ? t('保存中…') : confirmLabel}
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
            disabled={pending}
            onChange={(event) => setName(event.target.value)}
          />
        </div>
      </form>
    </DialogShell>
  );
}

function RowMenuTrigger({
  label,
  testId,
  triggerRef,
}: {
  label: string;
  testId?: string;
  triggerRef?: RefObject<HTMLButtonElement | null>;
}) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <DropdownMenuTrigger
            render={
              <Button
                ref={triggerRef}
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

export function useNewGroupDialog(conversationKey: string | null) {
  const [open, setOpen] = useState(false);
  const [seenKey, setSeenKey] = useState(conversationKey);
  if (seenKey !== conversationKey) {
    setSeenKey(conversationKey);
    setOpen(false);
  }
  return [open, setOpen] as const;
}

// A project row's trailing `•••` (Rex's row control, C3): rename in place (C53), icon, group, project settings and
// archive.
export function SidebarProjectMenu({
  name,
  icon,
  color,
  group,
  groupNames,
  conversationKey,
  onRename,
  onIcon,
  onMove,
  onSettings,
  onArchive,
}: {
  name: string;
  icon: ProjectIcon | null | undefined;
  color: ProjectColor | null | undefined;
  group: string | null;
  groupNames: readonly string[];
  conversationKey: string | null;
  onRename: () => void;
  onIcon: (patch: Pick<PatchProjectBody, 'icon' | 'color'>) => void;
  onMove: (group: string | null) => void;
  onSettings: () => void;
  onArchive: () => void;
}) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [newGroupOpen, setNewGroupOpen] = useNewGroupDialog(conversationKey);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  return (
    <>
      <DropdownMenu open={open} onOpenChange={setOpen}>
        <RowMenuTrigger
          label={t('{name} 的菜单', { name })}
          testId="sidebar-project-menu"
          triggerRef={triggerRef}
        />
        <RowMenuContent>
          <KeyedMenuItem shortcut="R" className={SIDEBAR_MENU_ITEM_CLS} onClick={onRename}>
            <Pencil />
            {t('重命名')}
          </KeyedMenuItem>
          <DropdownMenuSub>
            <KeyedMenuSubTrigger
              shortcut="I"
              className={SIDEBAR_MENU_ITEM_CLS}
              data-testid="sidebar-project-icon"
            >
              <Image />
              {t('图标')}
            </KeyedMenuSubTrigger>
            <KeyedMenuSubContent
              aria-label={t('图标')}
              data-testid="project-icon-picker"
              className="w-69 gap-0 p-1 pointer-coarse:w-72"
            >
              <ProjectIconGrid
                icon={icon}
                color={color}
                onChange={(patch) => {
                  onIcon(patch);
                  setOpen(false);
                }}
              />
            </KeyedMenuSubContent>
          </DropdownMenuSub>
          <DropdownMenuSub>
            <KeyedMenuSubTrigger
              shortcut="G"
              className={SIDEBAR_MENU_ITEM_CLS}
              data-testid="sidebar-project-group"
            >
              <Folders />
              {t('分组')}
            </KeyedMenuSubTrigger>
            <KeyedMenuSubContent
              aria-label={t('分组')}
              data-testid="sidebar-project-group-menu"
              className={SIDEBAR_MENU_CLS}
            >
              {groupNames.map((groupName) => (
                <KeyedMenuItem
                  key={groupName}
                  data-testid={`sidebar-project-group-option-${groupName}`}
                  className={SIDEBAR_MENU_ITEM_CLS}
                  onClick={() => onMove(groupName)}
                >
                  <span className="min-w-0 flex-1 truncate">{groupName}</span>
                  {group === groupName && <Check className="size-4 flex-none" />}
                </KeyedMenuItem>
              ))}
              {group !== null && (
                <KeyedMenuItem
                  data-testid="sidebar-project-group-remove"
                  className={SIDEBAR_MENU_ITEM_CLS}
                  onClick={() => onMove(null)}
                >
                  <FolderMinus />
                  {t('移出分组')}
                </KeyedMenuItem>
              )}
              {(groupNames.length > 0 || group !== null) && <DropdownMenuSeparator />}
              <KeyedMenuItem
                data-testid="sidebar-project-group-new"
                className={SIDEBAR_MENU_ITEM_CLS}
                onClick={() => setNewGroupOpen(true)}
              >
                <FolderPlus />
                {t('新建分组')}
              </KeyedMenuItem>
            </KeyedMenuSubContent>
          </DropdownMenuSub>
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
      {newGroupOpen && (
        <NameDialog
          open
          title={t('新建分组')}
          label={t('分组名称')}
          confirmLabel={t('保存')}
          initial=""
          returnFocusTo={triggerRef.current ?? undefined}
          onClose={() => setNewGroupOpen(false)}
          onSubmit={(next) => {
            onMove(next);
            setNewGroupOpen(false);
          }}
        />
      )}
    </>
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
