import { TODO_TITLE_MAX_CHARS } from '@cairn/shared';
import {
  Archive,
  ArrowUpRight,
  Check,
  Ellipsis,
  Pencil,
  Play,
  RotateCw,
  Trash2,
} from 'lucide-react';
import { type FormEvent, useState } from 'react';
import { useApiMutations } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import type { TodoRecord } from '../types/records.js';
import { toastArchived } from './archive-toast.js';
import { MoveToProjectSub } from './task-move-menu.js';
import { canArchiveTodo, canRetryTodo } from './tasks-sections.js';
import { canMarkDone } from './use-mark-done.js';
import { useQuotaResume } from './use-quota-resume.js';

const RENAME_FORM = 'task-rename-form';

export function RenameDialog({
  todo,
  open,
  onClose,
}: {
  todo: TodoRecord;
  open: boolean;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [draft, setDraft] = useState(todo.title);
  const trimmed = draft.trim();
  const pending = mutations.patchTodo.isPending;
  const close = () => {
    if (!pending) onClose();
  };
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (trimmed === '' || trimmed === todo.title || pending) return;
    if (!live) {
      blockDemoWrite();
      onClose();
      return;
    }
    mutations.patchTodo.mutateAsync({ id: todo.id, body: { title: trimmed } }).then(
      () => onClose(),
      (error: unknown) => toastError(t('重命名失败，请重试。'), error),
    );
  };
  return (
    <DialogShell
      title={t('重命名任务')}
      open={open}
      onClose={close}
      busy={pending}
      size="s"
      footer={
        <>
          <Button variant="secondary" className={DIALOG_BUTTON} onClick={close} disabled={pending}>
            {t('取消')}
          </Button>
          <Button
            variant="primary"
            type="submit"
            form={RENAME_FORM}
            className={DIALOG_BUTTON}
            disabled={trimmed === '' || trimmed === todo.title || pending}
          >
            {pending ? t('保存中…') : t('保存')}
          </Button>
        </>
      }
    >
      <form id={RENAME_FORM} onSubmit={submit}>
        <Input
          autoFocus
          data-testid="task-rename-input"
          maxLength={TODO_TITLE_MAX_CHARS}
          aria-label={t('任务名称')}
          value={draft}
          disabled={pending}
          onChange={(event) => setDraft(event.target.value)}
        />
      </form>
    </DialogShell>
  );
}

export function TaskRowMenu({
  todo,
  deadEndBlockers = [],
  onOpen,
  onMarkDone,
  readOnly = false,
  active = true,
}: {
  todo: TodoRecord;
  deadEndBlockers?: readonly string[];
  onOpen: () => void;
  onMarkDone?: () => void;
  readOnly?: boolean;
  active?: boolean;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const quotaResume = useQuotaResume(teamId, todo);
  const quotaHeld = todo.quotaWait != null;
  const [dialog, setDialog] = useState<'rename' | 'delete' | null>(null);
  const continueAnyway = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    const remaining = (todo.blockedBy ?? []).filter((id) => !deadEndBlockers.includes(id));
    mutations.patchTodo.mutate({ id: todo.id, body: { blockedBy: remaining } });
  };
  const retry = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.orchestrateTodo.mutate(todo.id, {
      onSuccess: () => toastSuccess(t('已重新提交重试')),
      onError: (error) => toastError(t('无法重试任务，请重试。'), error),
    });
  };
  const archive = () => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    void mutations.setTodoArchived.mutateAsync({ id: todo.id, archived: true }).then(
      () =>
        toastArchived(t, todo.title, (handlers) => {
          void mutations.setTodoArchived
            .mutateAsync({ id: todo.id, archived: false })
            .catch((error: unknown) => handlers.onError(error));
        }),
      (error: unknown) => toastError(t('无法归档任务。'), error),
    );
  };
  const remove = () => {
    if (mutations.deleteTodo.isPending) return;
    if (!live) {
      setDialog(null);
      blockDemoWrite();
      return;
    }
    mutations.deleteTodo.mutate(todo.id, {
      onSuccess: () => setDialog(null),
      onError: (error) => toastError(t('删除任务失败，请重试。'), error),
    });
  };
  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    data-testid="task-row-menu-button"
                    className="size-6 text-content-secondary pointer-coarse:size-11"
                    aria-label={t('{title} 的菜单', { title: todo.title })}
                  />
                }
              />
            }
          >
            <Ellipsis />
          </TooltipTrigger>
          <TooltipContent side="bottom" sideOffset={8}>
            {t('更多')}
          </TooltipContent>
        </Tooltip>
        <KeyedMenuContent
          align="end"
          sideOffset={4}
          aria-label={t('更多')}
          className="w-auto min-w-40"
        >
          <KeyedMenuItem shortcut="O" data-action="open" onClick={onOpen}>
            <ArrowUpRight />
            {t('打开任务')}
          </KeyedMenuItem>
          {!readOnly && (
            <>
              {quotaHeld && quotaResume.armed && todo.latestBuildId != null && (
                <KeyedMenuItem
                  shortcut="T"
                  data-action="quota-resume"
                  data-scheduled=""
                  aria-pressed={true}
                  disabled={quotaResume.pending}
                  onClick={() => {
                    if (!live) {
                      blockDemoWrite();
                      return;
                    }
                    quotaResume.cancel();
                  }}
                >
                  <RotateCw />
                  {t('取消自动继续')}
                </KeyedMenuItem>
              )}
              {deadEndBlockers.length > 0 && (
                <KeyedMenuItem data-action="continue-anyway" onClick={continueAnyway}>
                  <Play />
                  {t('继续运行')}
                </KeyedMenuItem>
              )}

              {canRetryTodo(todo) && (
                <KeyedMenuItem shortcut="T" data-action="retry" onClick={retry}>
                  <RotateCw />
                  {t('重试')}
                </KeyedMenuItem>
              )}
              <MoveToProjectSub todo={todo} />
              {canMarkDone(todo) && onMarkDone !== undefined && (
                <KeyedMenuItem shortcut="C" data-action="done" onClick={onMarkDone}>
                  <Check />
                  {t('标记完成')}
                </KeyedMenuItem>
              )}
              <KeyedMenuItem shortcut="R" data-action="rename" onClick={() => setDialog('rename')}>
                <Pencil />
                {t('重命名')}
              </KeyedMenuItem>
              <DropdownMenuSeparator />
              {canArchiveTodo(todo) && (
                <KeyedMenuItem shortcut="A" data-action="archive" onClick={archive}>
                  <Archive />
                  {t('归档')}
                </KeyedMenuItem>
              )}
              <KeyedMenuItem
                shortcut="D"
                confirms
                variant="destructive"
                data-action="delete"
                onClick={() => setDialog('delete')}
              >
                <Trash2 />
                {t('删除')}
              </KeyedMenuItem>
            </>
          )}
        </KeyedMenuContent>
      </DropdownMenu>
      {active && dialog === 'rename' && (
        <RenameDialog todo={todo} open onClose={() => setDialog(null)} />
      )}
      <DeleteConfirm
        open={active && dialog === 'delete'}
        busy={mutations.deleteTodo.isPending}
        title={t('删除任务？')}
        name={todo.title}
        consequence={t('此操作不可撤销。')}
        ariaLabel={t('删除任务')}
        onClose={() => {
          if (!mutations.deleteTodo.isPending) setDialog(null);
        }}
        onConfirm={remove}
      />
    </>
  );
}
