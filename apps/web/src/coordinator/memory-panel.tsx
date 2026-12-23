import type { MemoryEditRecord, MemoryRecord, PatchMemoryBody, ProjectRecord } from '@cairn/shared';
import { WORKSPACE_MARKERS } from '@cairn/shared';
import { cn } from 'cn';
import { ChevronRight, MoreHorizontal, Pencil, Trash2 } from 'lucide-react';
import type { ReactNode } from 'react';
import { useContext, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useConnected } from '../api/connection-state.js';
import {
  useApiMutations,
  useChiefMemoryUsage,
  useCurrentMemoryEdit,
  useMemories,
  useMemoryCorrections,
  useProjectRepoInstructions,
  useProjects,
} from '../api/hooks.js';
import { type OpenFile, OpenFileContext } from '../board/file-pane.js';
import { ProjectInstructionsField } from '../board/project-instructions-field.js';
import { ICON_BTN_ICON, IconTooltip } from '../components/icon-tooltip.js';
import { DelayedGate } from '../components/loading-frames.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '../components/ui/collapsible.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import {
  MemoryChangeDiff,
  MemoryEditComposer,
  memoryEditTouchedFiles,
} from './memory-edit-composer.js';
import {
  isAutoInjected,
  isMemoryTitleUnchanged,
  memoriesByLayer,
  memoryFileNameHint,
  memoryFileNameIssueMessage,
  memorySaveErrorMessage,
  normalizeMemoryFileName,
  resolveCorrectionCheckProjectId,
  splitMemoryContent,
  validateMemoryFileName,
} from './memory-list.js';

const ROW_GRID_CLS =
  'grid w-full grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-6 gap-y-0.5 @[36rem]/memory:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]';
const HEAD_CLS = 'text-ui font-normal text-foreground';
const HINT_CLS = 'mt-1 text-ui text-content-secondary';
// A head action takes the close button's ink.
const HEAD_ICON_CLS = 'text-content-secondary hover:text-foreground';

const updatedOn = (at: number, t: TFunc) => {
  const date = new Date(at);
  return t('{mo}月{d}日', {
    mo: date.getMonth() + 1,
    d: date.getDate(),
    monthShort: date.toLocaleString('en', { month: 'short' }),
  });
};

function MoreSection({
  label,
  meta,
  testId,
  children,
}: {
  label: string;
  meta: string | null;
  testId: string;
  children: ReactNode;
}) {
  return (
    <Collapsible data-testid={testId}>
      <CollapsibleTrigger className="group flex min-h-11 w-full cursor-pointer items-center gap-3 px-0 py-2.5 text-left text-ui text-content-secondary outline-none hover:text-foreground">
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {meta !== null && <span className="flex-none text-content-secondary">{meta}</span>}
        <ChevronRight
          aria-hidden
          className="size-4 flex-none transition-transform group-data-[panel-open]:rotate-90"
          strokeWidth={1.75}
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="pb-4 [&>:first-child]:mt-0">{children}</CollapsibleContent>
    </Collapsible>
  );
}

type Revealed = Record<string, { before: string; after: string }>;

function useCloseBeforeOpen<Layer>(layer: Layer | null): Layer | null {
  const [committed, setCommitted] = useState(layer);
  useLayoutEffect(() => setCommitted(() => layer), [layer]);
  return committed === layer ? layer : null;
}

function LeaveDetailOnOpenFile({
  onLeave,
  children,
}: {
  onLeave: () => void;
  children: ReactNode;
}) {
  const openFile = useContext(OpenFileContext);
  const openAboveDetail: OpenFile | undefined =
    openFile === undefined
      ? undefined
      : (...args) => {
          onLeave();
          openFile(...args);
        };
  return <OpenFileContext.Provider value={openAboveDetail}>{children}</OpenFileContext.Provider>;
}

export function MemoryPanel({
  live,
  teamId,
  project,
  initialMemoryId,
  active = true,
}: {
  live: boolean;
  teamId: string | undefined;
  project:
    | (Pick<ProjectRecord, 'id' | 'name' | 'instructions'> & { archivedAt?: number | null })
    | null;
  initialMemoryId?: string | null | undefined;
  active?: boolean;
}) {
  const { t } = useI18n();
  const connected = useConnected();
  const memoriesQ = useMemories(teamId, live);
  const correctionsQ = useMemoryCorrections(teamId, live);
  const projectsQ = useProjects(teamId, live);
  const usageQ = useChiefMemoryUsage(teamId, live && project === null);
  const editQ = useCurrentMemoryEdit(teamId, live && teamId !== undefined);
  const repoInstructionsQ = useProjectRepoInstructions(
    project?.id,
    live && connected && project !== null,
  );
  const repoInstructions = repoInstructionsQ.data ?? [];
  const mutations = useApiMutations(teamId);
  const [openId, setOpenId] = useState<string | null>(null);
  const [revealed, setRevealed] = useState<Revealed>({});
  const revealedFor = useRef<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [discardTarget, setDiscardTarget] = useState<'edit' | 'dialog' | null>(null);
  const [editing, setEditing] = useState<{ title: string; content: string } | null>(null);
  const scopeProjectId = project?.id ?? null;
  const [trackedProjectId, setTrackedProjectId] = useState(scopeProjectId);
  if (trackedProjectId !== scopeProjectId) {
    setTrackedProjectId(scopeProjectId);
    setOpenId(null);
    setEditing(null);
    setConfirming(false);
    setDiscardTarget(null);
  }
  const listRef = useRef<HTMLDivElement>(null);
  const autoHeadingRef = useRef<HTMLHeadingElement>(null);
  const detailBodyRef = useRef<HTMLDListElement>(null);
  const editContentRef = useRef<HTMLTextAreaElement>(null);
  const memories = memoriesQ.data ?? [];
  const { injected, lookup } = memoriesByLayer(memories, project?.id ?? null);
  const touchedFiles = memoryEditTouchedFiles(editQ.data);
  const reveal = (next: Revealed) => {
    setRevealed(next);
    const first = Object.keys(next)[0];
    if (first === undefined) return;
    requestAnimationFrame(() =>
      listRef.current
        ?.querySelector(`[data-memory-id="${CSS.escape(first)}"]`)
        ?.scrollIntoView({ block: 'center' }),
    );
  };
  const showEditChanges = (edit: MemoryEditRecord) => {
    const next: Revealed = {};
    for (const receipt of edit.receipts) {
      const key = `${receipt.scope ?? 'team'}:${receipt.file ?? WORKSPACE_MARKERS.memoryIndex}`;
      const memory = memories.find((m) => `${m.projectId ?? 'team'}:${m.title}` === key);
      if (memory !== undefined)
        next[memory.id] = { before: receipt.before ?? '', after: receipt.after ?? '' };
    }
    reveal(next);
  };
  useEffect(() => {
    if (initialMemoryId == null || revealedFor.current === initialMemoryId) return;
    const memory = memoriesQ.data?.find((m) => m.id === initialMemoryId);
    if (memory === undefined) return;
    revealedFor.current = initialMemoryId;
    reveal({
      [memory.id]: { before: memory.history?.at(-1)?.content ?? '', after: memory.content },
    });
  });
  const rowDate = (memory: MemoryRecord) =>
    touchedFiles.has(`${memory.projectId ?? 'team'}:${memory.title}`)
      ? t('刚刚更新')
      : memory.source?.startsWith('import:')
        ? t('未验证导入')
        : t('更新于 {date}', { date: updatedOn(memory.updatedAt, t) });
  const open = memories.find((memory) => memory.id === openId) ?? null;
  const projectArchived = project?.archivedAt != null;
  const openProjectArchived =
    open === null
      ? projectArchived
      : open.projectId !== null &&
        (project?.id === open.projectId
          ? projectArchived
          : (projectsQ.data ?? []).some((p) => p.id === open.projectId && p.archivedAt != null));
  const deleting = mutations.deleteMemory;
  const updating = mutations.updateMemory;
  const openProjectName =
    open === null
      ? (project?.name ?? null)
      : open.projectId === null
        ? null
        : project?.id === open.projectId
          ? project.name
          : (projectsQ.data?.find((item) => item.id === open.projectId)?.name ?? null);
  const scopeLabel =
    open === null
      ? (project?.name ?? t('团队'))
      : open.projectId === null
        ? t('团队')
        : (openProjectName ?? t('项目'));
  const layerLabel = (memory: MemoryRecord) =>
    isAutoInjected(memory.layer) ? t('核心') : t('可检索 · 不自动注入');

  const dialogLayer = useCloseBeforeOpen(
    !active
      ? null
      : discardTarget !== null
        ? 'discard'
        : open === null
          ? null
          : confirming
            ? 'confirm'
            : 'detail',
  );

  const startDelete = () => {
    deleting.reset();
    setConfirming(true);
  };
  const confirmDelete = () => {
    if (open === null || deleting.isPending) return;
    deleting.mutate(
      { memoryId: open.id },
      {
        onSuccess: () => {
          setConfirming(false);
          setOpenId(null);
        },
      },
    );
  };

  const startEdit = () => {
    if (open === null) return;
    updating.reset();
    setEditing({ title: open.title, content: open.content });
  };
  const cancelEdit = () => {
    if (updating.isPending) return;
    if (editing !== null && !editUnchanged) {
      setDiscardTarget('edit');
      return;
    }
    updating.reset();
    setEditing(null);
  };
  const titleUnchanged =
    open !== null &&
    editing !== null &&
    (isAutoInjected(open.layer) || isMemoryTitleUnchanged(editing.title, open.title));
  const editUnchanged =
    open !== null && editing !== null && editing.content === open.content && titleUnchanged;
  const titleIssue =
    open !== null && editing !== null && !isAutoInjected(open.layer)
      ? validateMemoryFileName(editing.title)
      : null;
  const titleHint =
    open !== null && editing !== null && !isAutoInjected(open.layer)
      ? memoryFileNameHint(editing.title, t)
      : null;
  const saveAlert =
    titleIssue !== null && titleIssue !== 'empty'
      ? memoryFileNameIssueMessage(titleIssue, t)
      : updating.isError
        ? memorySaveErrorMessage(updating.error, t)
        : null;
  const saveEdit = () => {
    if (open === null || editing === null || updating.isPending || titleIssue !== null) return;
    const body: PatchMemoryBody = {};
    if (editing.content !== open.content) body.content = editing.content;
    if (!isAutoInjected(open.layer) && !isMemoryTitleUnchanged(editing.title, open.title)) {
      body.title = normalizeMemoryFileName(editing.title) ?? editing.title;
    }
    if (body.content === undefined && body.title === undefined) {
      setEditing(null);
      return;
    }
    updating.mutate(
      { memoryId: open.id, body },
      {
        onSuccess: (record) => {
          setEditing(null);
          setOpenId(record.id);
        },
        onError: (error) => {
          markErrorSurfaced(error);
        },
      },
    );
  };

  const rows = (heading: string, list: MemoryRecord[]) =>
    list.length === 0 ? null : (
      <div className="mt-5">
        <h3 className={HEAD_CLS}>{heading}</h3>
        <ul className="-mx-3 mt-1 flex flex-col gap-0.5">
          {list.map((memory) => (
            <li
              key={memory.id}
              data-memory-id={memory.id}
              data-revealed={revealed[memory.id] !== undefined ? '' : undefined}
              className="rounded-(--radius-control) data-revealed:bg-(--sidebar-hover)"
            >
              <Button
                variant="ghost"
                data-slot="memory-row"
                aria-label={t('打开记忆：{title}', { title: memory.title })}
                className="h-auto min-h-11 w-full justify-start rounded-(--radius-control) border-0 px-3 py-3 text-left text-ui font-normal whitespace-normal"
                onClick={() => setOpenId(memory.id)}
              >
                <span className={ROW_GRID_CLS}>
                  <span
                    data-slot="memory-title"
                    className="col-start-1 row-start-1 min-w-0 truncate text-foreground underline decoration-content-secondary underline-offset-4"
                  >
                    {memory.title}
                  </span>
                  <span
                    data-slot="memory-summary"
                    className="col-span-2 row-start-2 truncate text-content-secondary @[36rem]/memory:col-span-1 @[36rem]/memory:col-start-2 @[36rem]/memory:row-start-1"
                  >
                    {splitMemoryContent(memory.content).summary}
                  </span>
                  <span
                    data-slot="memory-date"
                    className="col-start-2 row-start-1 whitespace-nowrap text-content-secondary @[36rem]/memory:col-start-3"
                  >
                    {rowDate(memory)}
                  </span>
                </span>
              </Button>
              {revealed[memory.id] !== undefined && (
                <div className="px-3 pb-3">
                  <MemoryChangeDiff
                    before={revealed[memory.id]?.before ?? ''}
                    after={revealed[memory.id]?.after ?? ''}
                  />
                </div>
              )}
            </li>
          ))}
        </ul>
      </div>
    );

  const autoMemory = (() => {
    if (live && memoriesQ.data === undefined && memoriesQ.isError) {
      return (
        <div role="alert" className="mt-4 flex items-center gap-3 py-3">
          <p className="min-w-0 flex-1 text-ui text-foreground">{t('记忆未能加载，请重试。')}</p>
          <Button
            variant="secondary"
            disabled={memoriesQ.isFetching}
            onClick={() => void memoriesQ.refetch()}
          >
            {t('重试')}
          </Button>
        </div>
      );
    }
    if (live && memoriesQ.data === undefined) {
      return (
        <div role="status" aria-label={t('正在加载记忆')} className="mt-5 min-h-40">
          <DelayedGate active>
            <Skeleton className="h-4 w-24" />
            <div className="-mx-3 mt-1">
              {[0, 1, 2].map((key) => (
                <div key={key} className={cn(ROW_GRID_CLS, 'px-3 py-3')}>
                  <Skeleton className="h-4 w-28" />
                  <Skeleton className="h-4 w-full @max-[36rem]/memory:hidden" />
                  <Skeleton className="h-4 w-16" />
                </div>
              ))}
            </div>
          </DelayedGate>
        </div>
      );
    }
    return (
      <>
        {rows(t('可自动注入'), injected)}
        {rows(t('记忆文件'), lookup)}
      </>
    );
  })();

  const empty = (!live || memoriesQ.data !== undefined) && injected.length + lookup.length === 0;
  const content = open === null ? null : splitMemoryContent(open.content);
  const usage = project === null ? (usageQ.data?.usage ?? null) : null;
  const usageRows = (() => {
    if (usage === null) return null;
    const byId = new Map(memories.map((memory) => [memory.id, memory]));
    const ids = [
      ...usage.teamMemoryIds.map((id) => ({ id, tag: null as string | null })),
      ...usage.projectMemoryIds.map((id) => ({ id, tag: t('项目') })),
      ...usage.recalledMemoryIds.map((id) => ({ id, tag: t('按消息召回') })),
    ];
    return (
      <MoreSection
        testId="memory-usage"
        label={t('本轮使用')}
        meta={t('注入了 {n} 条', { n: ids.length })}
      >
        <p className="m-0 text-ui text-content-secondary">
          {t('最近一轮对话实际注入给 Coordinator 的记忆。')}
        </p>
        {ids.length === 0 ? (
          <p className="mt-2 text-ui text-content-secondary">{t('这一轮没有注入记忆。')}</p>
        ) : (
          <ul className="-mx-3 mt-1 flex flex-col gap-0.5">
            {ids.map(({ id, tag }) => {
              const memory = byId.get(id);
              return (
                <li key={`${tag ?? 'team'}-${id}`}>
                  {memory === undefined ? (
                    <div className="px-3 py-3 text-ui text-content-secondary">
                      {t('已失效的记忆')}
                      {tag !== null && <span className="ml-2 text-ui">{tag}</span>}
                    </div>
                  ) : (
                    <Button
                      variant="ghost"
                      data-slot="memory-row"
                      aria-label={t('打开记忆：{title}', { title: memory.title })}
                      className="h-auto min-h-11 w-full justify-start rounded-(--radius-control) border-0 px-3 py-3 text-left text-ui font-normal whitespace-normal"
                      onClick={() => setOpenId(memory.id)}
                    >
                      <span className={ROW_GRID_CLS}>
                        <span
                          data-slot="memory-title"
                          className="col-start-1 row-start-1 min-w-0 truncate text-foreground underline decoration-content-secondary underline-offset-4"
                        >
                          {memory.title}
                        </span>
                        <span
                          data-slot="memory-summary"
                          className="col-span-2 row-start-2 truncate text-content-secondary @[36rem]/memory:col-span-1 @[36rem]/memory:col-start-2 @[36rem]/memory:row-start-1"
                        >
                          {splitMemoryContent(memory.content).summary}
                        </span>
                        {tag !== null && (
                          <span className="col-start-2 row-start-1 whitespace-nowrap text-content-secondary @[36rem]/memory:col-start-3">
                            {tag}
                          </span>
                        )}
                      </span>
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </MoreSection>
    );
  })();
  const corrections = (correctionsQ.data?.corrections ?? []).filter(
    (entry) => project === null || entry.projectId === null || entry.projectId === project.id,
  );
  const createCorrectionCheck = (correction: (typeof corrections)[number]) => {
    if (projectArchived) return;
    const targetProjectId = resolveCorrectionCheckProjectId(
      project,
      correction.projectId,
      projectsQ.data ?? [],
    );
    const rule = correction.pointedRule ?? correction.ownerWords;
    if (targetProjectId !== null) {
      mutations.createTodo.mutate(
        {
          projectId: targetProjectId,
          spec: t('检查并固化以下反复出现的纠正：{words}', { words: rule }),
        },
        {
          onSuccess: () => toastSuccess(t('已创建检查任务')),
          onError: (error) => toastError(t('创建检查任务失败，请重试。'), error),
        },
      );
      return;
    }
    mutations.chiefSend.mutate(
      {
        threadId: null,
        content: t('请创建一个检查任务，确保「{words}」这条规则被遵守。', { words: rule }),
      },
      {
        onSuccess: () => toastSuccess(t('已让 Coordinator 创建检查任务')),
        onError: (error) => toastError(t('创建检查任务失败，请重试。'), error),
      },
    );
  };
  return (
    <div
      ref={listRef}
      data-testid="memory-list"
      className="@container/memory flex flex-auto flex-col"
    >
      {project !== null && live && (
        <div className="mt-4">
          <h3 className={HEAD_CLS}>{t('项目说明')}</h3>
          <p className={HINT_CLS}>
            {t(
              '可选的 Cairn 补充说明（非仓库规则或个人工作流偏好）；本项目的每个对话和 Coordinator 都会读到并遵守。',
            )}
          </p>
          {repoInstructions.length > 0 && (
            <p
              data-testid="project-repo-instructions"
              className="mt-2 text-ui text-content-secondary"
            >
              {t('已自动关联仓库 {files}，随代码库实时同步，无需手动导入。', {
                files: repoInstructions.map((f) => f.path).join('、'),
              })}
            </p>
          )}
          <div className="mt-3">
            <ProjectInstructionsField
              key={project.id}
              project={project}
              teamId={teamId}
              disabled={projectArchived}
              confirmActions
              testId="project-instructions-input"
            />
          </div>
        </div>
      )}
      <div className="mt-6">
        <h3
          ref={autoHeadingRef}
          tabIndex={-1}
          className={cn(
            HEAD_CLS,
            'rounded-(--radius-mark) outline-none focus-visible:outline-solid focus-visible:outline-1 focus-visible:outline-offset-0 focus-visible:outline-(--focus-ring) focus-visible:shadow-(--focus-glow)',
          )}
        >
          {t('自动记忆')}
        </h3>
        <p className={HINT_CLS}>
          {project === null
            ? empty
              ? t('Coordinator 尚未记录团队笔记。')
              : t('Coordinator 在所有项目里都会用到的笔记。')
            : empty
              ? t('Coordinator 尚未在这个项目里记录笔记。')
              : t('Coordinator 在这个项目里工作时自己写下的笔记。')}
        </p>
        {!connected && (
          <p className="mt-1 text-ui text-content-secondary">
            {t('离线中。记忆只能查看，重新连接后才能编辑或删除。')}
          </p>
        )}
      </div>
      {autoMemory}
      <div className="mt-6 flex flex-col">
        {corrections.length > 0 && (
          <MoreSection
            testId="memory-corrections"
            label={t('纠正与规则固化')}
            meta={t('{n} 条', { n: corrections.length })}
          >
            <p className="m-0 text-ui text-content-secondary">
              {t('Coordinator 记录到的重复纠正，可以直接转成检查任务长期守住。')}
            </p>
            <ul className="-mx-3 mt-1 flex flex-col gap-0.5">
              {corrections.map((correction) => (
                <li
                  key={correction.id}
                  className="flex items-center gap-3 px-3 py-3 text-ui"
                  data-slot="correction-row"
                >
                  <div className="min-w-0 flex-1">
                    <p className="m-0 truncate text-foreground">{correction.ownerWords}</p>
                    <p className="m-0 mt-0.5 truncate text-ui text-content-secondary">
                      {(correction.pointedRule ?? correction.pointedFile) !== null
                        ? `${correction.pointedRule ?? correction.pointedFile} · ${updatedOn(correction.createdAt, t)}`
                        : updatedOn(correction.createdAt, t)}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    disabled={
                      !connected ||
                      projectArchived ||
                      mutations.createTodo.isPending ||
                      mutations.chiefSend.isPending
                    }
                    data-testid="create-correction-check-btn"
                    onClick={() => createCorrectionCheck(correction)}
                  >
                    {t('创建检查任务')}
                  </Button>
                </li>
              ))}
            </ul>
          </MoreSection>
        )}
        {usageRows}
      </div>
      {live && !projectArchived && (
        <MemoryEditComposer
          teamId={teamId}
          projectId={project?.id ?? null}
          onShowChanges={showEditChanges}
        />
      )}
      <DialogShell
        open={dialogLayer === 'detail'}
        title={open?.title ?? ''}
        subtitle={open === null ? undefined : `${scopeLabel} · ${layerLabel(open)}`}
        initialFocus={editing === null ? detailBodyRef : editContentRef}
        onClose={() => {
          if (updating.isPending) return;
          if (editing !== null && !editUnchanged) {
            setDiscardTarget('dialog');
            return;
          }
          setEditing(null);
          setOpenId(null);
        }}
        headerAction={
          live && connected && editing === null && !openProjectArchived ? (
            // C27: the file's actions sit behind one icon-only ghost button beside close, leaving the title its line.
            <DropdownMenu>
              <IconTooltip
                label={t('更多操作')}
                side="bottom"
                trigger={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        data-testid="memory-detail-actions"
                        className={HEAD_ICON_CLS}
                      />
                    }
                  />
                }
              >
                <MoreHorizontal aria-hidden className={ICON_BTN_ICON} />
              </IconTooltip>
              <KeyedMenuContent align="end">
                <KeyedMenuItem shortcut="E" onClick={startEdit}>
                  <Pencil aria-hidden />
                  {t('编辑')}
                </KeyedMenuItem>
                <DropdownMenuSeparator />
                <KeyedMenuItem shortcut="D" variant="destructive" onClick={startDelete}>
                  <Trash2 aria-hidden />
                  {t('删除…')}
                </KeyedMenuItem>
              </KeyedMenuContent>
            </DropdownMenu>
          ) : undefined
        }
        footer={
          editing !== null ? (
            <>
              <Button variant="secondary" disabled={updating.isPending} onClick={cancelEdit}>
                {t('取消')}
              </Button>
              <Button
                variant="primary"
                disabled={updating.isPending || editUnchanged || titleIssue !== null}
                onClick={saveEdit}
              >
                {updating.isPending ? t('保存中…') : t('保存')}
              </Button>
            </>
          ) : live && open !== null && !openProjectArchived ? (
            <MemoryEditComposer
              embedded
              teamId={teamId}
              projectId={open.projectId}
              file={isAutoInjected(open.layer) ? WORKSPACE_MARKERS.memoryIndex : open.title}
            />
          ) : undefined
        }
      >
        {open !== null && content !== null && editing !== null ? (
          <div className="space-y-4">
            {!isAutoInjected(open.layer) && (
              <div>
                <label htmlFor="memory-edit-title" className="text-ui text-content-secondary">
                  {t('文件名')}
                </label>
                <Input
                  id="memory-edit-title"
                  data-testid="memory-edit-title"
                  className="mt-0.5"
                  placeholder={t('例如 code-style.md')}
                  value={editing.title}
                  aria-invalid={titleIssue !== null && titleIssue !== 'empty'}
                  aria-describedby={
                    saveAlert !== null
                      ? 'memory-edit-alert'
                      : titleHint !== null
                        ? 'memory-edit-title-hint'
                        : undefined
                  }
                  disabled={updating.isPending}
                  onChange={(e) => {
                    if (updating.isError) updating.reset();
                    setEditing({ ...editing, title: e.target.value });
                  }}
                />
                <p
                  id="memory-edit-title-hint"
                  data-testid="memory-edit-title-hint"
                  className="m-0 mt-1 min-h-4.5 text-caption text-content-secondary"
                >
                  {titleHint}
                </p>
              </div>
            )}
            <div>
              <label htmlFor="memory-edit-content" className="text-ui text-content-secondary">
                {t('记忆内容')}
              </label>
              <Textarea
                id="memory-edit-content"
                ref={editContentRef}
                data-testid="memory-edit-content"
                className="mt-0.5 min-h-40"
                value={editing.content}
                disabled={updating.isPending}
                onChange={(e) => {
                  if (updating.isError) updating.reset();
                  setEditing({ ...editing, content: e.target.value });
                }}
              />
            </div>
            <div className="min-h-5">
              {saveAlert !== null && (
                <p id="memory-edit-alert" role="alert" className="m-0 text-ui text-destructive">
                  {saveAlert}
                </p>
              )}
            </div>
          </div>
        ) : (
          open !== null &&
          content !== null && (
            <dl ref={detailBodyRef} tabIndex={-1} className="space-y-4 outline-none">
              <div>
                <dt className="text-ui text-content-secondary">{t('更新于')}</dt>
                <dd className="mt-0.5 text-ui">{updatedOn(open.updatedAt, t)}</dd>
              </div>
              <div>
                <dt className="text-ui text-content-secondary">{t('概要')}</dt>
                <dd className="mt-0.5 text-ui break-words">{content.summary}</dd>
              </div>
              {content.details !== '' && (
                <div>
                  <dt className="text-ui text-content-secondary">{t('详情')}</dt>
                  <dd className="mt-1 text-ui break-words">
                    <LeaveDetailOnOpenFile onLeave={() => setOpenId(null)}>
                      <ChatMarkdown text={content.details} />
                    </LeaveDetailOnOpenFile>
                  </dd>
                </div>
              )}
            </dl>
          )
        )}
      </DialogShell>
      <DeleteConfirm
        open={dialogLayer === 'confirm'}
        busy={deleting.isPending}
        title={t('删除记忆？')}
        ariaLabel={t('删除这条记忆')}
        name={open?.title ?? ''}
        consequence={t('只删除这条记忆，不影响保存它的对话。')}
        confirmLabel={deleting.isPending ? t('正在删除…') : undefined}
        pending={deleting.isPending}
        error={
          deleting.isError && (
            <p role="alert" className="m-0 mt-3 text-ui text-destructive">
              {t('没有删除成功，记忆保持原样，请重试。')}
            </p>
          )
        }
        finalFocus={() => {
          if (open !== null) return true;
          return (
            listRef.current?.querySelector<HTMLElement>('[data-slot="memory-row"]') ??
            autoHeadingRef.current
          );
        }}
        onClose={() => {
          if (!deleting.isPending) setConfirming(false);
        }}
        onConfirm={confirmDelete}
      />
      <AlertDialogShell
        open={dialogLayer === 'discard'}
        title={t('放弃未保存的修改？')}
        ariaLabel={t('放弃修改')}
        onClose={() => setDiscardTarget(null)}
        footer={
          <AlertDialogActions
            cancelLabel={t('继续编辑')}
            confirmLabel={t('放弃修改')}
            onCancel={() => setDiscardTarget(null)}
            onConfirm={() => {
              const closeDialog = discardTarget === 'dialog';
              setDiscardTarget(null);
              updating.reset();
              setEditing(null);
              if (closeDialog) setOpenId(null);
            }}
          />
        }
      >
        <p className="m-0 text-ui text-content-secondary">{t('关闭后，未保存的修改会丢失。')}</p>
      </AlertDialogShell>
    </div>
  );
}
