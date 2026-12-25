import { cleanup, signal, Text, View } from "nsh";
import type { CairnProject, CairnThreadPr } from "../api/types";
import { isBootstrapPending } from "../lib/async-list-state";
import { presentRepoKind, projectRepoTarget } from "../lib/git-settings";
import { activeProjects, bootstrapData, connectionState, openProjectSettings, refreshBootstrapQuiet } from "../store/app-store";
import { loadWorktrees, saveGitSettings, worktreesOpen } from "../store/git-settings";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { GlassIconButton, GlassPillGroup, SettingsGroup, SettingsPressRow, StatusBadge } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { ToggleSwitch } from "../ui/settings-parts";
import { AllWorktrees, WorktreeSettings } from "./Worktrees";

const hasRepo = (p: CairnProject) => p.repoKind === "github" || p.repoKind === "local" || p.repoKind === "hosted";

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
      <GlassIconButton testID="git-refresh" icon="refresh" accessibilityLabel="刷新工作树" loading={refreshing()} onPress={() => void refresh()} />
    </GlassPillGroup>
  );
}

export function GitSection() {
  const data = () => bootstrapData();
  const settings = () => data()?.gitSettings ?? null;
  const listing = () => Boolean(settings() && worktreesOpen());
  cleanup(() => worktreesOpen.set(false));
  const projects = activeProjects;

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
          <SettingsGroup title="Pull Request">
            <View testID="git-autofix-summary" class="py-3 flex-row items-center gap-3">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">{settings() ? "默认开启 AutoFix" : "AutoFix"}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {settings() ? "新 PR 的检查没通过，或收到评审意见时，自动修复。" : "PR 检查没通过时自动修复。"}
                </Text>
              </View>
              <If when={settings()}>
                {(git) => (
                  <ToggleSwitch
                    testID="git-autofix-toggle"
                    accessibilityLabel="默认开启 AutoFix"
                    checked={git().autoFixNewPrs}
                    onChange={(autoFixNewPrs) => void saveGitSettings({ autoFixNewPrs })}
                  />
                )}
              </If>
              <If when={!settings()}>
                <StatusBadge label="默认开启" tone="running" />
              </If>
            </View>
          </SettingsGroup>

          <If when={settings()}>{(git) => <WorktreeSettings settings={git()} />}</If>

          <SettingsGroup title="各项目的仓库">
            <If when={projects().length === 0 && isBootstrapPending(connectionState(), bootstrapData() !== null)}>
              <View testID="git-projects-loading" class="px-3 py-2">
                <SkeletonRows count={2} label="正在加载项目仓库…" inGroup />
              </View>
            </If>
            <If when={projects().length === 0 && !isBootstrapPending(connectionState(), bootstrapData() !== null)}>
              <EmptyState title="暂无项目" detail="新建并关联本地文件夹或 GitHub 仓库后，可从这里打开它的 Git 设置。" />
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
