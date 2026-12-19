import { SKILL_ARCHIVE_AFTER_DAYS, SKILL_PAGE_COPY } from '@cairn/shared';
import { resolveScenario } from '@fixtures/scenario.js';
import { cn } from 'cn';
import { ChevronDown, ChevronRight, Download, Ellipsis, Puzzle } from 'lucide-react';
import { Suspense, useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError } from '../api/client.js';
import { useApiMutations, useArchivedSkills, useMachines, useSkills } from '../api/hooks.js';
import { mapMachines, mapSkills } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { TOPBAR_TEXT_BUTTON } from '../board/filter-panel.js';
import { shortDate } from '../board/rel-time.js';
import { Disclosure } from '../components/disclosure.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { DelayedDialogFallback } from '../components/loading-frames.js';
import { KeyedMenuContent, KeyedMenuItem, KeyedMenuRadioItem } from '../components/menu-keys.js';
import { QueryBoundary } from '../components/query-state.js';
import { SETTINGS_ROW_CLS, SettingsCard } from '../components/settings-list.js';
import { retryableLazy } from '../components/subtree-error-boundary.js';
import { SyncHealthBanner } from '../components/sync-health-banner.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuRadioGroup,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Empty } from '../components/ui/empty.js';
import { SearchField, SearchInput } from '../components/ui/search-field.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { useEmbeddedShellActive } from '../pages/embedded-shell.js';
import { PageShell } from '../pages/shell.js';
import { GlobalInstructionsCard } from './global-instructions-card.js';
import { SKILLS_HREF } from './hrefs.js';
import {
  RES_SEARCH_ROW_CLS,
  ResourceList,
  ResourceNewButton,
  ResourceRow,
  RowChevron,
  RowDesc,
  RowMeta,
  RowText,
  RowTitle,
} from './parts.js';
import { SkillDetailView, skillSourceMarks } from './skill-detail-view.js';
import { SkillImportDialog } from './skill-import-dialog.js';

const SkillDialog = retryableLazy(() =>
  import('./skill-dialog.js').then((m) => ({ default: m.SkillDialog })),
);

const SORT_OPTIONS = ['默认', '名称'] as const;
const SORT_KEYS: Record<(typeof SORT_OPTIONS)[number], string> = { 默认: 'D', 名称: 'N' };
type SortKind = (typeof SORT_OPTIONS)[number];
const DAY_MS = 24 * 60 * 60_000;
const SKILL_UPDATE_CHECK_COOLDOWN_MS = 5 * 60_000;
const lastSkillUpdateCheckByTeam = new Map<string, number>();

export function shouldCheckSkillUpdates(
  teamId: string,
  now: number = Date.now(),
  seen: Map<string, number> = lastSkillUpdateCheckByTeam,
): boolean {
  const previous = seen.get(teamId);
  if (
    previous !== undefined &&
    now >= previous &&
    now - previous < SKILL_UPDATE_CHECK_COOLDOWN_MS
  ) {
    return false;
  }
  seen.set(teamId, now);
  return true;
}

export function SkillsPage() {
  const { t } = useI18n();
  const active = useEmbeddedShellActive();
  const [searchParams, setSearchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const [archivedOpen, setArchivedOpen] = useState(false);
  const skillsQ = useSkills(teamId, live);
  const archivedQ = useArchivedSkills(teamId, live && archivedOpen);
  const machinesQ = useMachines(teamId, live);
  const machines = live ? mapMachines(machinesQ.data ?? []) : (fixture.resources?.machines ?? []);
  const rows = live ? mapSkills(skillsQ.data ?? []) : (fixture.resources?.skills ?? []);
  const archivedRows = live ? (archivedQ.data ?? []) : (fixture.resources?.archivedSkills ?? []);
  const now = Date.now();
  const managedRows = rows.filter((row) => row.computerName === undefined);
  const computerRows = rows.filter((row) => row.computerName !== undefined);
  const empty = (!live || skillsQ.isSuccess) && managedRows.length === 0;
  const [sort, setSort] = useState<SortKind>('默认');
  const [query, setQuery] = useState('');
  const [hostOpen, setHostOpen] = useState(false);
  const needle = query.trim().toLowerCase();
  const filterByNeedle = (items: typeof rows) =>
    needle === ''
      ? items
      : items.filter((row) => `${row.name} ${row.description}`.toLowerCase().includes(needle));
  const sortItems = (items: typeof rows) =>
    sort === '名称' ? [...items].sort((a, b) => a.name.localeCompare(b.name)) : items;
  const managedSkills = sortItems(filterByNeedle(managedRows));
  const computerSkills = sortItems(filterByNeedle(computerRows));

  const checkUpdates = mutations.checkSkillUpdates.mutate;
  useEffect(() => {
    if (!live || teamId === undefined) return;
    if (!shouldCheckSkillUpdates(teamId)) return;
    checkUpdates();
  }, [live, teamId, checkUpdates]);

  const activeSkillId = searchParams.get('skill');
  const inDetail = activeSkillId !== null && activeSkillId !== '';
  const activeSkill = inDetail ? rows.find((row) => row.name === activeSkillId) : undefined;

  const openSkill = useCallback(
    (skillId: string) => {
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.set('skill', skillId);
        return next;
      });
    },
    [setSearchParams],
  );

  const closeSkill = useCallback(() => {
    setSearchParams((prev) => {
      if (!prev.has('skill')) return prev;
      const next = new URLSearchParams(prev);
      next.delete('skill');
      return next;
    });
  }, [setSearchParams]);

  const [createOpen, setCreateOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [deleting, setDeleting] = useState<{
    id: string;
    name: string;
    fromDetail?: boolean;
  } | null>(null);

  // The row leaves at once (the skill list drops it optimistically) and the confirm closes with it; a failure puts the
  // row back and says so.
  const remove = () => {
    if (deleting === null) return;
    const { id, fromDetail } = deleting;
    setDeleting(null);
    if (!live) return;
    mutations.deleteSkill.mutate(id, {
      onSuccess: (result) => {
        if (!result.systemTrash)
          toastSuccess(t('副本不在废纸篓，已移到 {path}', { path: result.trashedTo }));
        if (fromDetail) closeSkill();
      },
      onError: (error) => {
        if (error instanceof ApiError && error.status === 404) {
          if (fromDetail) closeSkill();
          return;
        }
        toastError(t('删除技能失败，请重试。'), error);
      },
    });
  };

  const toggleLock = (id: string, locked: boolean) => {
    if (!live) return;
    mutations.lockSkill.mutate(
      { id, locked },
      {
        onSuccess: () => {
          if (locked) toastSuccess(t('已锁定：Agent 不会再修改或归档「{name}」。', { name: id }));
        },
        onError: (error) => toastError(t('未能更改锁定，请重试。'), error),
      },
    );
  };

  const restore = (id: string) => {
    if (!live) return;
    mutations.restoreSkill.mutate(id, {
      onError: (error) =>
        toastError(
          error instanceof ApiError && error.status === 409
            ? t('已有同名技能，先改名或删除它再恢复。')
            : t('恢复技能失败，请重试。'),
          error,
        ),
    });
  };

  const lifecycleMeta = (skill: (typeof rows)[number]): string[] => {
    const life = skill.lifecycle;
    if (life === undefined) return [];
    if (life.locked) return [t('已锁定')];
    const items: string[] = [];
    if (life.soak !== undefined) {
      items.push(
        life.soak.status === 'graduated'
          ? t('已通过 {target} 天试运行', { target: life.soak.targetDays })
          : t('试运行 {days}/{target} 天', {
              days: life.soak.elapsedDays,
              target: life.soak.targetDays,
            }),
      );
    }
    if (life.staleSince !== null && life.archivesAt !== null) {
      const lastActive = life.archivesAt - SKILL_ARCHIVE_AFTER_DAYS * DAY_MS;
      items.push(
        t('{days} 天未用', { days: Math.floor((now - lastActive) / DAY_MS) }),
        t('{date}自动归档', { date: shortDate(life.archivesAt, t) }),
      );
    }
    return items;
  };

  const hideArchivedSection = live
    ? archivedQ.isSuccess && archivedRows.length === 0
    : archivedRows.length === 0;

  const archivedSection = hideArchivedSection ? null : (
    <div className="mt-4" data-testid="archived-skills-section">
      <SettingsCard>
        <Button
          variant="ghost"
          data-testid="archived-skills-toggle"
          aria-expanded={archivedOpen}
          className={cn(
            SETTINGS_ROW_CLS,
            'h-auto w-full rounded-none font-normal text-content-secondary hover:bg-menu-hover hover:text-foreground dark:hover:bg-menu-hover',
          )}
          onClick={() => setArchivedOpen((open) => !open)}
        >
          <span className="truncate text-ui">
            {archivedQ.data !== undefined || !live
              ? t('已归档（{count}）', { count: archivedRows.length })
              : t('已归档')}
          </span>
          <ChevronRight
            aria-hidden
            className={cn(
              'size-5 flex-none text-content-secondary transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
              archivedOpen && 'rotate-90',
            )}
          />
        </Button>
        <Disclosure open={archivedOpen}>
          <div>
            {live && archivedQ.isError && archivedQ.data === undefined ? (
              <div
                role={archivedOpen ? 'alert' : undefined}
                data-testid="archived-skills-error"
                className={cn(SETTINGS_ROW_CLS, 'text-ui text-content-secondary')}
              >
                <span>{t('技能未能加载')}</span>
                <Button
                  variant="ghost"
                  size="sm"
                  className="pointer-coarse:h-11"
                  data-testid="archived-skills-retry"
                  disabled={archivedQ.isFetching}
                  onClick={() => void archivedQ.refetch()}
                >
                  {t('重试')}
                </Button>
              </div>
            ) : (
              archivedRows.map((skill) => (
                <ResourceRow key={skill.id} data-testid="archived-skill-row">
                  <RowText>
                    <RowTitle>{skill.name}</RowTitle>
                    <RowDesc>{skill.description ?? ''}</RowDesc>
                  </RowText>
                  <RowMeta>{t('{date}归档', { date: shortDate(skill.archivedAt, t) })}</RowMeta>
                  <Button
                    variant="link"
                    size="sm"
                    data-testid="archived-skill-restore"
                    onClick={() => restore(skill.id)}
                  >
                    {t('恢复')}
                  </Button>
                </ResourceRow>
              ))
            )}
          </div>
        </Disclosure>
      </SettingsCard>
    </div>
  );

  const computerSkillsSection =
    computerSkills.length === 0 ? null : (
      <div className="mt-4" data-testid="computer-skills-section">
        <SettingsCard>
          <Button
            variant="ghost"
            data-testid="computer-skills-toggle"
            aria-expanded={hostOpen}
            className={cn(
              SETTINGS_ROW_CLS,
              'h-auto w-full rounded-none font-normal text-content-secondary hover:bg-menu-hover hover:text-foreground dark:hover:bg-menu-hover',
            )}
            onClick={() => setHostOpen((open) => !open)}
          >
            <span className="truncate text-ui">
              {t('来自执行机（{count}）', { count: computerSkills.length })}
            </span>
            <ChevronRight
              aria-hidden
              className={cn(
                'size-5 flex-none text-content-secondary transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
                hostOpen && 'rotate-90',
              )}
            />
          </Button>
          <Disclosure open={hostOpen}>
            <div>
              {computerSkills.map((skill) => (
                <ResourceRow key={skill.name} onOpen={() => openSkill(skill.name)}>
                  <RowText>
                    <RowTitle>{skill.name}</RowTitle>
                    <RowDesc>{skill.description}</RowDesc>
                  </RowText>
                  <RowMeta>{t('来自 {name}', { name: skill.computerName ?? '' })}</RowMeta>
                  <RowChevron />
                </ResourceRow>
              ))}
            </div>
          </Disclosure>
        </SettingsCard>
      </div>
    );

  return (
    <PageShell route={SKILLS_HREF} title={t('技能')} selected={SKILLS_HREF} fixture={fixture}>
      {inDetail ? (
        <SkillDetailView
          skillId={activeSkillId}
          skill={activeSkill}
          onBack={closeSkill}
          onRenamed={openSkill}
          onRequestDelete={(target) => setDeleting({ ...target, fromDetail: true })}
        />
      ) : (
        <>
          <SyncHealthBanner machines={machines} className="mt-2 mb-3" />
          <GlobalInstructionsCard teamId={teamId} live={live} />
          <QueryBoundary
            query={live ? skillsQ : undefined}
            isEmpty={managedRows.length === 0}
            loadingLabel={t('正在加载技能')}
            errorTitle={t('技能未能加载')}
            className="mt-2"
            empty={
              <>
                <EmptyState
                  testId="resource-empty"
                  className="mt-6"
                  icon={Puzzle}
                  title={t(SKILL_PAGE_COPY.empty)}
                  action={{ label: t('新建技能'), onClick: () => setCreateOpen(true) }}
                />
                <div className="mt-2 flex justify-center">
                  <Button
                    variant="ghost"
                    size="sm"
                    className={TOPBAR_TEXT_BUTTON}
                    onClick={() => setImportOpen(true)}
                    data-testid="resource-import"
                  >
                    <Download aria-hidden className="size-4 text-content-secondary" />
                    {t('导入')}
                  </Button>
                </div>
                {archivedSection}
                {computerSkillsSection}
              </>
            }
          >
            <div
              data-testid="skills-toolbar"
              className={cn(RES_SEARCH_ROW_CLS, 'mt-2 flex-wrap items-center')}
            >
              <SearchField className="min-w-44 flex-1">
                <SearchInput
                  type="text"
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                  onKeyDown={(event) => {
                    if (isImeComposing(event)) return;
                    if (event.key === 'Escape' && query !== '') {
                      event.preventDefault();
                      event.stopPropagation();
                      setQuery('');
                    }
                  }}
                  placeholder={t('搜索技能')}
                  aria-label={t('搜索技能')}
                />
              </SearchField>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="secondary" className="pointer-coarse:h-11" />}
                >
                  <span>{t('排序：{option}', { option: t(sort) })}</span>
                  <ChevronDown className="size-5" />
                </DropdownMenuTrigger>
                <KeyedMenuContent align="end" side="bottom" sideOffset={8} aria-label={t('排序')}>
                  <DropdownMenuRadioGroup
                    value={sort}
                    onValueChange={(next) => setSort(next as SortKind)}
                  >
                    {SORT_OPTIONS.map((option) => (
                      <KeyedMenuRadioItem
                        key={option}
                        value={option}
                        shortcut={SORT_KEYS[option]}
                        closeOnClick
                      >
                        <span>{t(option)}</span>
                      </KeyedMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </KeyedMenuContent>
              </DropdownMenu>
              <div className="flex flex-none items-center gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  className={TOPBAR_TEXT_BUTTON}
                  onClick={() => setImportOpen(true)}
                  data-testid="resource-import"
                >
                  <Download aria-hidden className="size-4 text-content-secondary" />
                  {t('导入')}
                </Button>
                {!empty && <ResourceNewButton onClick={() => setCreateOpen(true)} />}
              </div>
            </div>
            {managedSkills.length === 0 ? (
              <Empty
                data-testid="skill-search-empty"
                className="mt-4 flex-none items-start justify-start p-0 text-left text-ui text-content-secondary"
              >
                {t('没有匹配的技能。')}
              </Empty>
            ) : (
              <ResourceList>
                {managedSkills.map((skill) => (
                  <ResourceRow
                    key={skill.name}
                    onOpen={() => openSkill(skill.name)}
                    menu={
                      <DropdownMenu>
                        <IconTooltip
                          label={t('{name} 的菜单', { name: skill.name })}
                          trigger={
                            <DropdownMenuTrigger
                              render={
                                <Button
                                  variant="ghost"
                                  size="icon-sm"
                                  data-testid="skill-row-menu"
                                  className="text-content-secondary hover:bg-transparent hover:text-foreground aria-expanded:bg-menu-hover aria-expanded:text-foreground pointer-coarse:size-11 dark:hover:bg-transparent dark:aria-expanded:bg-menu-hover"
                                />
                              }
                            />
                          }
                        >
                          <Ellipsis aria-hidden strokeWidth={1.75} />
                        </IconTooltip>
                        <KeyedMenuContent
                          side="bottom"
                          align="end"
                          sideOffset={4}
                          className="w-auto min-w-40"
                        >
                          <KeyedMenuItem
                            data-testid="skill-row-menu-toggle"
                            onClick={() =>
                              live &&
                              mutations.patchSkillState.mutate({
                                skillId: skill.name,
                                enabled: skill.enabled === false,
                              })
                            }
                          >
                            {skill.enabled === false ? t('启用') : t('停用')}
                          </KeyedMenuItem>
                          {skill.lifecycle !== undefined && (
                            <KeyedMenuItem
                              shortcut="L"
                              data-testid="skill-row-menu-lock"
                              onClick={() => toggleLock(skill.name, !skill.lifecycle?.locked)}
                            >
                              {skill.lifecycle.locked ? t('解锁') : t('锁定')}
                            </KeyedMenuItem>
                          )}
                          <KeyedMenuItem
                            shortcut="D"
                            confirms
                            variant="destructive"
                            data-testid="skill-row-menu-delete"
                            onClick={() => setDeleting({ id: skill.name, name: skill.name })}
                          >
                            {t('删除')}
                          </KeyedMenuItem>
                        </KeyedMenuContent>
                      </DropdownMenu>
                    }
                  >
                    <RowText>
                      <RowTitle>{skill.name}</RowTitle>
                      <RowDesc>{skill.description}</RowDesc>
                    </RowText>
                    {(() => {
                      const harnessLabel =
                        skill.sourceHarness === 'shared'
                          ? t('共享目录')
                          : (skill.sourceHarness?.trim() ?? '');
                      const originMeta =
                        skill.origin === 'local'
                          ? [
                              t('本机发现{harness}', {
                                harness: harnessLabel !== '' ? ` · ${harnessLabel}` : '',
                              }),
                            ]
                          : harnessLabel !== ''
                            ? [harnessLabel]
                            : [];
                      const meta = [
                        ...originMeta,
                        ...(skill.enabled === false ? [t('已停用')] : []),
                        ...skillSourceMarks(skill.source, t),
                        ...lifecycleMeta(skill),
                      ];
                      return (
                        meta.length > 0 && (
                          <RowMeta className="max-sm:flex max-sm:flex-col max-sm:items-end">
                            {meta.map((part, index) => (
                              <span key={part}>
                                {index > 0 && <span className="max-sm:hidden">{' · '}</span>}
                                {part}
                              </span>
                            ))}
                          </RowMeta>
                        )
                      );
                    })()}
                    <RowChevron />
                  </ResourceRow>
                ))}
              </ResourceList>
            )}
            {archivedSection}
            {computerSkillsSection}
          </QueryBoundary>
        </>
      )}
      <Suspense
        fallback={
          <DelayedDialogFallback
            open={createOpen && active}
            title={t('新建技能')}
            size="m"
            onClose={() => setCreateOpen(false)}
            testId="skill-dialog-loading"
          />
        }
      >
        <SkillDialog open={createOpen && active} onClose={() => setCreateOpen(false)} />
      </Suspense>
      <SkillImportDialog
        open={importOpen && active}
        onClose={() => setImportOpen(false)}
        computerSkills={computerRows}
      />
      <DeleteConfirm
        open={deleting !== null && active}
        title={t('删除技能？')}
        name={deleting?.name ?? ''}
        consequence={t(
          '技能会从所有电脑和智能体里一起移除，包括你本机自己的文件夹；可在「已归档」里恢复。',
        )}
        ariaLabel={t('删除技能')}
        onClose={() => setDeleting(null)}
        onConfirm={remove}
      />
    </PageShell>
  );
}
