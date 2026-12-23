import { cleanup, signal, Text, View } from "nsh";
import { repositoryName } from "../lib/project-repositories";
import type { CairnProject, CairnThreadPr } from "../api/types";
import { matchesGitQuery, presentAutoFixStatus, presentCheckSummary, presentRepoKind, projectRepoTarget } from "../lib/git-settings";
import { activeProjects, bootstrapData, openProjectSettings, refreshBootstrapQuiet, selectView, settingsOpen, settingsQuery } from "../store/app-store";
import { loadWorktrees, saveGitSettings, worktreesOpen } from "../store/git-settings";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { GlassIconButton, GlassPillGroup, MacButton, SettingsGroup, SettingsPressRow, StatusBadge } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { ToggleSwitch } from "../ui/settings-parts";
import { AllWorktrees, WorktreeSettings } from "./Worktrees";

const hasRepo = (p: CairnProject) => p.repoKind === "github" || p.repoKind === "local" || p.repoKind === "hosted";

function AutoFixPrRow(props: { pr: CairnThreadPr; hasTask: boolean; onOpenTask: () => void }) {
  const status = () => presentAutoFixStatus(props.pr);
  const checks = () => presentCheckSummary(props.pr.checks);
  return (
    <View testID={`git-pr-row-${props.pr.number}`} class="py-3 gap-1.5">
      <View class="flex-row items-center gap-2.5">
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {`${props.pr.repo} #${props.pr.number}`}
            </Text>
            <StatusBadge label={status().label} tone={status().tone} />
          </View>
          <Text class="text-[12px] text-foreground/85" style={{ numberOfLines: 1 }}>
            {props.pr.title}
          </Text>
        </View>
        <If when={props.hasTask}>
          <MacButton
            testID={`git-pr-open-task-${props.pr.number}`}
            label="查看任务"
            onPress={props.onOpenTask}
          />
        </If>
      </View>
      <View class="flex-row items-center gap-2 flex-wrap">
        <Text class="text-[11px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
          {`${props.pr.branch} → ${props.pr.base}`}
        </Text>
        <Text class="text-[11px] text-muted-foreground">·</Text>
        <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {checks()}
        </Text>
        <Text class="text-[11px] text-muted-foreground">·</Text>
        <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {status().detail}
        </Text>
      </View>
    </View>
  );
}

function ProjectGitRow(props: { project: CairnProject; prs: readonly CairnThreadPr[]; last: boolean }) {
  const active = () => props.prs.filter((pr) => pr.state === "open" || pr.state === "draft").length;
  const count = () => props.project.repositories?.length ?? 0;
  return (
    <SettingsPressRow testID={`git-project-${props.project.id}`} last={props.last} onPress={() => openProjectSettings(props.project.id)}>
      <View class="min-w-0 flex-1 gap-0.5">
        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.project.name}
        </Text>
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {`${projectRepoTarget(props.project) || presentRepoKind(props.project.repoKind)}${count() > 1 ? ` 等 ${count()} 个仓库` : ""}`}
        </Text>
      </View>
      <If when={hasRepo(props.project)}>
        <Text class="shrink-0 text-[12px] text-muted-foreground">
          {[props.project.baseBranch?.trim() || "main", active() > 0 && `${active()} 个活跃 PR`].filter(Boolean).join(" · ")}
        </Text>
      </If>
      <Icon name="chevron-right" size={16} tone="muted" />
    </SettingsPressRow>
  );
}

const refreshing = signal(false);

export function GitPageActions() {
  const refresh = async () => {
    refreshing.set(true);
    try {
      await Promise.all([refreshBootstrapQuiet(), loadWorktrees()]);
    } finally {
      refreshing.set(false);
    }
  };
  return (
    <GlassPillGroup>
      <GlassIconButton testID="git-refresh" icon="refresh" accessibilityLabel="刷新 Git 状态" loading={refreshing()} onPress={() => void refresh()} />
    </GlassPillGroup>
  );
}

export function GitSection() {
  const data = () => bootstrapData();
  const query = () => settingsQuery();
  const settings = () => data()?.gitSettings ?? null;
  const listing = () => Boolean(settings() && worktreesOpen());
  cleanup(() => worktreesOpen.set(false));
  const projects = () =>
    activeProjects().filter((p) =>
      matchesGitQuery(query(), [p.name, p.githubRepo, p.localPath, p.repoName, p.baseBranch, ...(p.repositories ?? []).map(repositoryName)]),
    );
  const todoIds = () => new Set((data()?.todos ?? []).map((t) => t.id));
  const prs = () =>
    (data()?.prs ?? []).filter(
      (pr) =>
        !pr.dismissed &&
        matchesGitQuery(query(), [pr.repo, `#${pr.number}`, pr.title, pr.branch, pr.base]),
    );

  return (
    <View class="gap-5">
      <If when={!data()}>
        <SettingsGroup title="Git 与 AutoFix">
          <SkeletonRows inGroup count={4} label="加载 Git 与 AutoFix 设置" />
        </SettingsGroup>
      </If>

      <If when={listing()}>
        <AllWorktrees />
      </If>

      <If when={Boolean(data()) && !listing()}>
        <View class="gap-5">
          <SettingsGroup title={prs().length > 0 ? `AutoFix · ${prs().length} 个任务 PR` : "AutoFix"}>
            <View testID="git-autofix-summary" class="py-3 flex-row items-center gap-3">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">{settings() ? "新 PR 检查失败时自动修复" : "PR 检查失败自动修复"}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {settings() ? "连续修 10 轮还没过就暂停，等你来看。已经开着的 PR 不受影响。" : "任务的 PR 检查失败时自动修复，连续失败太多次会暂停。"}
                </Text>
              </View>
              <If when={settings()}>
                {(git) => (
                  <ToggleSwitch
                    testID="git-autofix-toggle"
                    accessibilityLabel="新 PR 自动修复"
                    checked={git().autoFixNewPrs}
                    onChange={(autoFixNewPrs) => void saveGitSettings({ autoFixNewPrs })}
                  />
                )}
              </If>
              <If when={!settings()}>
                <StatusBadge label="默认开启" tone="running" />
              </If>
            </View>

            <If when={prs().length === 0}>
              <View class="py-3">
                <Text class="text-[12px] text-muted-foreground">
                  {query().trim()
                    ? "没有匹配当前搜索词的任务 PR。"
                    : "任务开的 PR 会列在这里。"}
                </Text>
              </View>
            </If>

            <Each of={prs()} key={(pr) => `${pr.repo}#${pr.number}`}>
              {(pr) => (
                <AutoFixPrRow
                  pr={pr()}
                  hasTask={todoIds().has(pr().threadId)}
                  onOpenTask={() => {
                    selectView({
                      kind: "worker",
                      todoId: pr().threadId,
                      projectId: pr().projectId ?? null,
                    });
                    settingsOpen.set(false);
                  }}
                />
              )}
            </Each>
          </SettingsGroup>

          <If when={settings()}>{(git) => <WorktreeSettings settings={git()} />}</If>

          <SettingsGroup title="各项目的仓库">
            <If when={projects().length === 0}>
              <EmptyState
                title={query().trim() ? "没有匹配的项目" : "暂无项目"}
                detail={
                  query().trim()
                    ? "换个关键词试试，或清空搜索词查看全部项目。"
                    : "新建并关联本地文件夹或 GitHub 仓库后，可从这里打开它的 Git 设置。"
                }
              />
            </If>

            <Each of={projects()} key={(p) => p.id}>
              {(p, index) => (
                <ProjectGitRow
                  project={p()}
                  last={index() === projects().length - 1}
                  prs={(data()?.prs ?? []).filter((pr) => pr.projectId === p().id && !pr.dismissed)}
                />
              )}
            </Each>
          </SettingsGroup>
        </View>
      </If>
    </View>
  );
}
