import {
  githubRepoInputToRef,
  type ProjectModelChoice,
  type ProjectRecord,
  type TeamRoutingSettings,
} from '@cairn/shared';
import { cn } from 'cn';
import {
  Archive,
  ArchiveRestore,
  BookText,
  ChevronDown,
  FolderSearch,
  Settings2,
} from 'lucide-react';
import { type ReactNode, useState } from 'react';
import { type To, useNavigate, useParams, useSearchParams } from 'react-router';
import { useApiMutations, useModelSources, useProjects } from '../api/hooks.js';
import { toModelOptions } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettings } from '../api/routing-settings.js';
import { toastArchived } from '../board/archive-toast.js';
import { ProjectAvatar } from '../board/project-avatar.js';
import { ProjectIconPicker } from '../board/project-icon-picker.js';
import { ProjectInstructionsField } from '../board/project-instructions-field.js';
import { ProjectsFailed, ProjectsLoading } from '../board/project-not-found.js';
import { useMediaQuery } from '../board/use-narrow.js';
import { MemoryPanel } from '../chief/memory-panel.js';
import { EmptyState } from '../components/empty-state.js';
import { FORM_CONTROL_CLS } from '../components/form-layout.js';
import { ICON_BTN } from '../components/icon-tooltip.js';
import { NoticeBanner } from '../components/notice-banner.js';
import {
  SettingsNav,
  type SettingsNavGroup,
  SettingsTabStrip,
} from '../components/settings/settings-nav.js';
import {
  SETTINGS_SELECT_TRIGGER_CLS,
  SettingsCard,
  SettingsRow,
  SettingsRows,
} from '../components/settings-list.js';
import { AlertDialogActions, AlertDialogShell } from '../components/ui/alert-dialog-shell.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON } from '../components/ui/dialog-shell.js';
import { Input } from '../components/ui/input.js';
import { Popover, PopoverContent } from '../components/ui/popover.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { Separator } from '../components/ui/separator.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useFixtureArchiveEdits } from '../fixtures/project-archive-edits.js';
import type { ModelOption, ProjectContent } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { RouteDialog } from '../overlay/route-dialog.js';
import { RuleRow } from '../resources/routing-settings-page.js';
import { ProjectBaseBranchSelect } from './project-base-branch-select.js';

const SECTIONS = [
  { id: 'general', label: '通用', Icon: Settings2 },
  { id: 'memory', label: '记忆', Icon: BookText },
] as const;

type SectionId = (typeof SECTIONS)[number]['id'];

const NAV_TABS_QUERY = '(max-width: 767px)';

const ROW_INPUT_CLS = `${FORM_CONTROL_CLS} w-72 min-w-0 max-sm:flex-1`;

const NARROW_ROWS_CLS =
  'max-sm:[&_.settings-row]:flex-wrap max-sm:[&_.settings-row]:py-3 max-sm:[&_.settings-row>span]:w-full max-sm:[&_.settings-row>span]:max-w-full';

const HEAD_CLS = 'm-0 text-title font-title text-foreground';

const EMPTY_ROUTING: TeamRoutingSettings = { rules: [], policies: [] };

function Section({ title, children }: { title?: string; children: ReactNode }) {
  return (
    <section className="group/section flex flex-col gap-1">
      <Separator className="mb-1 group-first/section:hidden" />
      {title !== undefined && <h3 className={HEAD_CLS}>{title}</h3>}
      {children}
    </section>
  );
}

function coordinatorModelLabel(
  settings: TeamRoutingSettings,
  options: readonly ModelOption[],
): string | null {
  const rule = settings.rules.find((r) => r.use === 'coordinator');
  const modelId = rule?.modelId ?? settings.coordinatorDefault?.modelId ?? null;
  if (modelId === null) return null;
  return options.find((o) => o.modelId === modelId)?.modelName ?? modelId;
}

function ProjectModels({
  project,
  live,
  teamId,
}: {
  project: Pick<ProjectRecord, 'id' | 'modelOverrides'> | undefined;
  live: boolean;
  teamId: string | undefined;
}) {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const routingQ = useRoutingSettings(teamId, live);
  const sourcesQ = useModelSources(teamId, live);
  const mutations = useApiMutations(teamId);
  const settings = live
    ? (routingQ.data ?? EMPTY_ROUTING)
    : (fixture.resources?.routingSettings ?? EMPTY_ROUTING);
  const options = toModelOptions(
    live ? (sourcesQ.data?.sources ?? []) : (fixture.resources?.providerSources ?? []),
  );
  const save = (choice: ProjectModelChoice | null) => {
    if (project === undefined) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchProject.mutate(
      { id: project.id, body: { modelOverrides: { coordinator: choice } } },
      { onError: (error) => toastError(t('保存失败，请重试。'), error) },
    );
  };
  return (
    <SettingsCard className={NARROW_ROWS_CLS}>
      <RuleRow
        use="coordinator"
        label="Coordinator"
        status={null}
        testId="project-model-coordinator"
        rule={project?.modelOverrides?.coordinator ?? null}
        options={options}
        followDefault={{
          label: t('跟随团队默认'),
          detail: coordinatorModelLabel(settings, options),
          onPick: () => save(null),
        }}
        onSave={save}
      />
    </SettingsCard>
  );
}

export function ProjectSettingsPage() {
  const { t } = useI18n();
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { live, teamId } = useLiveData();
  const archiveEdits = useFixtureArchiveEdits();
  const fixture = resolveScenario(searchParams);
  const asked = searchParams.get('tab');
  const section: SectionId = asked === 'memory' ? 'memory' : 'general';
  const navTabs = useMediaQuery(NAV_TABS_QUERY);
  const [nameDraft, setNameDraft] = useState<string | null>(null);
  const [convRepo, setConvRepo] = useState('');
  const [convError, setConvError] = useState<string | null>(null);
  const [convBtnEl, setConvBtnEl] = useState<HTMLButtonElement | null>(null);
  const [convConfirmRepo, setConvConfirmRepo] = useState<string | null>(null);
  const [repoDraft, setRepoDraft] = useState<string | null>(null);
  const [repoError, setRepoError] = useState<string | null>(null);
  const [repoInputEl, setRepoInputEl] = useState<HTMLInputElement | null>(null);
  const projectsQ = useProjects(teamId, live, { includeArchived: true });
  const mutations = useApiMutations(teamId);
  const wireProject = live ? (projectsQ.data ?? []).find((p) => p.id === id) : undefined;
  const project: ProjectContent | undefined = live
    ? wireProject
      ? {
          name: wireProject.name,
          repoName: wireProject.repoName ?? wireProject.githubRepo ?? wireProject.localPath ?? '',
          hosted: wireProject.repoKind === 'hosted',
          defaultBranch: wireProject.baseBranch ?? '',
          description: wireProject.description ?? null,
          ...(wireProject.icon != null ? { icon: wireProject.icon } : {}),
          ...(wireProject.color != null ? { color: wireProject.color } : {}),
        }
      : undefined
    : id !== undefined && (fixture.projectNames === undefined || id in fixture.projectNames)
      ? fixture.project
      : undefined;
  const missing = live
    ? projectsQ.data !== undefined && wireProject === undefined
    : project === undefined;
  const fieldProject = live
    ? wireProject
    : id === undefined
      ? undefined
      : { id, description: project?.description ?? undefined };
  const memoryProject = live ? wireProject : { id: id ?? '', name: project?.name ?? '' };
  const repoKind = live ? wireProject?.repoKind : project?.hosted ? 'hosted' : project?.repoKind;
  const archived = live
    ? wireProject?.archivedAt != null
    : id !== undefined && archiveEdits.get(id) != null;
  const patch = (
    body: Parameters<typeof mutations.patchProject.mutate>[0]['body'],
    options?: { onSuccess?: () => void },
  ) => {
    if (id === undefined) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.patchProject.mutate(
      { id, body },
      {
        onSuccess: () => {
          toastSuccess(t('已保存'));
          options?.onSuccess?.();
        },
        onError: (error) => toastError(t('保存失败，请重试。'), error),
      },
    );
  };
  const saveName = () => {
    if (nameDraft === null) return;
    const next = nameDraft.trim();
    if (next === '' || next === project?.name) {
      setNameDraft(null);
      return;
    }
    patch({ name: next }, { onSuccess: () => setNameDraft(null) });
  };
  const setArchived = (next: boolean) => {
    if (id === undefined) return;
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.setProjectArchived.mutate(
      { id, archived: next },
      {
        onSuccess: () => {
          if (next)
            toastArchived(t, project?.name ?? '', (handlers) =>
              mutations.setProjectArchived.mutate({ id, archived: false }, handlers),
            );
          else toastSuccess(t('已取消归档'));
        },
        onError: (error) =>
          toastError(next ? t('无法归档项目。') : t('取消归档失败，请重试。'), error),
      },
    );
  };
  if (missing) {
    return (
      <RouteDialog title={t('项目设置')} size="form">
        <EmptyState
          testId="project-settings-missing"
          icon={FolderSearch}
          title={t('找不到这个项目')}
          description={t('它可能已被删除、改名，或你不在它所属的团队。')}
          action={{ label: t('打开 Coordinator'), onClick: () => navigate('/app') }}
          className="py-6"
        />
      </RouteDialog>
    );
  }
  const groups: SettingsNavGroup[] = [
    { heading: null, items: SECTIONS.map((s) => ({ id: s.id, label: t(s.label), Icon: s.Icon })) },
  ];
  const hrefFor = (next: string): To => {
    const params = new URLSearchParams(searchParams);
    if (next === 'general') params.delete('tab');
    else params.set('tab', next);
    const search = params.toString();
    return { search: search === '' ? '' : `?${search}` };
  };
  const loading = live && wireProject === undefined;
  const general = (
    <SettingsRows>
      <div className={cn('flex flex-col gap-3', NARROW_ROWS_CLS)}>
        {archived && (
          <NoticeBanner
            tone="info"
            icon={Archive}
            title={t('这个项目已归档')}
            body={t('取消归档后才能修改或运行任务。')}
          />
        )}
        <Section>
          <SettingsRow label={t('名称和图标')}>
            <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
              <ProjectIconPicker
                icon={project?.icon}
                color={project?.color}
                disabled={id === undefined}
                onChange={patch}
                triggerClassName={ICON_BTN}
                trigger={<ProjectAvatar name={project?.name} icon={project?.icon} />}
              />
              <Input
                aria-label={t('项目名称')}
                data-testid="project-name-input"
                className={ROW_INPUT_CLS}
                value={nameDraft ?? project?.name ?? ''}
                onChange={(event) => setNameDraft(event.target.value)}
                onBlur={saveName}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                    event.preventDefault();
                    saveName();
                  }
                  if (event.key === 'Escape' && nameDraft !== null) {
                    event.stopPropagation();
                    setNameDraft(null);
                  }
                }}
              />
            </div>
          </SettingsRow>
        </Section>
        <Section title={t('想做什么')}>
          {fieldProject !== undefined && (
            <ProjectInstructionsField
              key={fieldProject.id}
              field="description"
              project={fieldProject}
              teamId={teamId}
              testId="project-goal-input"
              textareaClassName="min-h-14 w-full"
            />
          )}
        </Section>
        <Section title={t('模型')}>
          <ProjectModels project={wireProject} live={live} teamId={teamId} />
        </Section>
        {repoKind === undefined && project !== undefined && (
          <Section>
            <SettingsRow label={t('仓库')} valueClassName="text-content-secondary">
              {t('没有仓库，可让 Coordinator 连接')}
            </SettingsRow>
          </Section>
        )}
        {repoKind !== undefined && (
          <Section title={t('仓库')}>
            <SettingsCard>
              {live && wireProject?.repoKind === 'github' ? (
                <SettingsRow label={t('仓库')}>
                  <Input
                    ref={setRepoInputEl}
                    aria-label={t('GitHub 仓库（owner/repo）')}
                    className={`${ROW_INPUT_CLS} font-mono`}
                    placeholder="owner/repo"
                    value={repoDraft ?? wireProject.githubRepo ?? ''}
                    onChange={(event) => {
                      setRepoDraft(event.target.value);
                      setRepoError(null);
                    }}
                  />
                  <Button
                    className={DIALOG_BUTTON}
                    aria-label={t('保存仓库')}
                    disabled={
                      mutations.patchProject.isPending ||
                      (repoDraft ?? wireProject.githubRepo ?? '').trim() ===
                        (wireProject.githubRepo ?? '').trim() ||
                      (repoDraft ?? '').trim() === ''
                    }
                    onClick={() => {
                      if (id === undefined) return;
                      const repo = githubRepoInputToRef((repoDraft ?? '').trim());
                      if (repo === null) {
                        setRepoError(t('GitHub 仓库格式应为 owner/repo。'));
                        return;
                      }
                      mutations.patchProject.mutate(
                        { id, body: { githubRepo: repo } },
                        {
                          onSuccess: () => {
                            setRepoDraft(null);
                            setRepoError(null);
                            toastSuccess(t('已保存'));
                          },
                          onError: (error) => toastError(t('仓库保存失败，请重试。'), error),
                        },
                      );
                    }}
                  >
                    {t('保存')}
                  </Button>
                  {repoInputEl !== null && (
                    <Popover
                      open={repoError !== null}
                      onOpenChange={(open) => {
                        if (!open) setRepoError(null);
                      }}
                    >
                      <PopoverContent
                        anchor={repoInputEl}
                        align="start"
                        sideOffset={6}
                        collisionPadding={12}
                        initialFocus={false}
                        finalFocus={false}
                        className="w-auto max-w-[min(20rem,calc(100vw-2rem))] p-2.5"
                      >
                        <p role="alert" className="m-0 text-ui text-destructive">
                          {repoError}
                        </p>
                      </PopoverContent>
                    </Popover>
                  )}
                </SettingsRow>
              ) : (
                <SettingsRow label={t('仓库')} valueClassName="font-mono">
                  {project?.repoName ?? ''}
                </SettingsRow>
              )}
              <SettingsRow label={t('目标分支')}>
                {live && wireProject?.repoKind !== undefined ? (
                  <ProjectBaseBranchSelect project={wireProject} />
                ) : (
                  <span
                    className={`prj-set-branch inline-flex w-32 items-center justify-between border px-2.5 font-mono ${SETTINGS_SELECT_TRIGGER_CLS}`}
                  >
                    {project?.defaultBranch ?? 'main'}
                    <ChevronDown className="size-4 text-content-secondary" />
                  </span>
                )}
              </SettingsRow>
              {live && wireProject?.repoKind === 'local' && (
                <SettingsRow
                  label={t('转换为 GitHub 形态')}
                  info={t(
                    '转换后以 GitHub 仓为唯一真值源，任务改从 GitHub 克隆执行，不再使用本机文件夹；有构建正在运行时不能转换。',
                  )}
                >
                  <div className="flex min-w-0 items-center gap-2 max-sm:w-full">
                    <Input
                      aria-label={t('GitHub 仓库（owner/repo）')}
                      className={`${ROW_INPUT_CLS} font-mono`}
                      placeholder="owner/repo"
                      value={convRepo}
                      onChange={(event) => {
                        setConvRepo(event.target.value);
                        setConvError(null);
                      }}
                    />
                    <Button
                      ref={setConvBtnEl}
                      className={DIALOG_BUTTON}
                      disabled={mutations.patchProject.isPending || convRepo.trim() === ''}
                      onClick={() => {
                        if (id === undefined) return;
                        const repo = githubRepoInputToRef(convRepo.trim());
                        if (repo === null) {
                          setConvError(t('GitHub 仓库格式应为 owner/repo。'));
                          return;
                        }
                        setConvConfirmRepo(repo);
                      }}
                    >
                      {mutations.patchProject.isPending && <RingSpinner data-icon="inline-start" />}
                      {t('转换')}
                    </Button>
                    <AlertDialogShell
                      open={convConfirmRepo !== null}
                      title={t('确定转换为 GitHub 仓库？')}
                      ariaLabel={t('转换为 GitHub 仓库')}
                      onClose={() => {
                        if (!mutations.patchProject.isPending) setConvConfirmRepo(null);
                      }}
                      footer={
                        <AlertDialogActions
                          cancelLabel={t('取消')}
                          confirmLabel={t('确认转换')}
                          confirmDisabled={mutations.patchProject.isPending}
                          onCancel={() => {
                            if (!mutations.patchProject.isPending) setConvConfirmRepo(null);
                          }}
                          onConfirm={() => {
                            if (id === undefined || convConfirmRepo === null) return;
                            const repo = convConfirmRepo;
                            setConvConfirmRepo(null);
                            mutations.patchProject.mutate(
                              {
                                id,
                                body: {
                                  repoKind: 'github',
                                  githubRepo: repo,
                                },
                              },
                              {
                                onSuccess: () => {
                                  setConvRepo('');
                                  setConvError(null);
                                  toastSuccess(t('已转换为 GitHub 仓库'));
                                },
                                onError: (error) => toastError(t('转换失败，请重试。'), error),
                              },
                            );
                          }}
                        />
                      }
                    >
                      <p className="m-0 text-ui text-content-secondary">
                        {t(
                          '转换后将改为从 GitHub 仓库（{repo}）克隆执行，不再使用本机文件夹，且不能转回本地形态。',
                          { repo: convConfirmRepo ?? '' },
                        )}
                      </p>
                    </AlertDialogShell>
                    {convBtnEl !== null && (
                      <Popover
                        open={convError !== null}
                        onOpenChange={(open) => {
                          if (!open) setConvError(null);
                        }}
                      >
                        <PopoverContent
                          anchor={convBtnEl}
                          align="start"
                          sideOffset={6}
                          collisionPadding={12}
                          initialFocus={false}
                          finalFocus={false}
                          className="w-auto max-w-[min(20rem,calc(100vw-2rem))] p-2.5"
                        >
                          <p role="alert" className="m-0 text-ui text-destructive">
                            {convError}
                          </p>
                        </PopoverContent>
                      </Popover>
                    )}
                  </div>
                </SettingsRow>
              )}
            </SettingsCard>
          </Section>
        )}
        <Section>
          <SettingsRow label={archived ? t('取消归档') : t('归档项目')}>
            <Button
              variant="secondary"
              data-testid="project-archive"
              disabled={mutations.setProjectArchived.isPending}
              onClick={() => setArchived(!archived)}
            >
              {archived ? (
                <ArchiveRestore data-icon="inline-start" />
              ) : (
                <Archive data-icon="inline-start" />
              )}
              {archived ? t('取消归档') : t('归档')}
            </Button>
          </SettingsRow>
        </Section>
      </div>
    </SettingsRows>
  );
  const body = loading ? (
    projectsQ.isError ? (
      <ProjectsFailed retrying={projectsQ.isFetching} onRetry={() => void projectsQ.refetch()} />
    ) : (
      <div className="flex min-h-28">
        <ProjectsLoading />
      </div>
    )
  ) : section === 'memory' ? (
    <MemoryPanel live={live} teamId={teamId} project={memoryProject ?? null} />
  ) : (
    <div className="pb-4">{general}</div>
  );
  return (
    <RouteDialog title={t('项目设置')} size="page" bleed>
      <div className="flex h-full min-h-0 max-md:flex-col">
        {navTabs ? (
          <div className="flex-none pt-2">
            <SettingsTabStrip groups={groups} current={section} hrefFor={hrefFor} />
          </div>
        ) : (
          <div className="w-(--settings-nav-w) flex-none border-r border-border">
            <SettingsNav groups={groups} current={section} hrefFor={hrefFor} search={null} />
          </div>
        )}
        <div
          data-testid="project-settings-body"
          className="min-h-0 min-w-0 flex-auto overflow-y-auto px-6 pt-4 max-md:px-4 max-md:pt-3"
        >
          <div
            className={cn(
              'mx-auto w-full max-w-170',
              section === 'memory' && !loading && 'flex min-h-full flex-col',
            )}
          >
            {body}
          </div>
        </div>
      </div>
    </RouteDialog>
  );
}
