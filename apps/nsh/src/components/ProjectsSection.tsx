import { colorScheme, effect, Text, untracked, View } from "nsh";
import type { CairnProject } from "../api/types";
import { formatBaseBranchTriggerLabel } from "../lib/project-branches";
import { projectColorValue } from "../lib/project-colors";
import {
  activeProjects,
  settingsProjectId,
  settingsQuery,
} from "../store/app-store";
import { archivedProjects, loadArchivedProjects, restoreProject } from "../store/project-settings";
import { Icon, projectIconName } from "../ui/icons";
import { MacButton, SettingsGroup, SettingsPressRow, SettingsRow } from "../ui/primitives";
import { BackButton } from "../ui/top-bar";
import { EmptyState } from "../ui/search-field";
import { ProjectArchiveRow, ProjectNameRow, ProjectTextField } from "./ProjectDetails";
import { ProjectBaseBranchPicker } from "./ProjectBaseBranchPicker";

const hasRepo = (p: CairnProject) => Boolean(p.githubRepo || p.localPath || p.repoKind);

function projectSubtitle(project: CairnProject): string {
  if (project.githubRepo) return project.githubRepo;
  if (project.localPath) return project.localPath;
  if (project.repoKind === "github") return "GitHub 仓库";
  if (project.repoKind === "local") return "本地文件夹";
  return "未关联代码仓库";
}

function ProjectTile(props: { project: CairnProject }) {
  return (
    <View class="h-7 w-7 items-center justify-center rounded-[8px] bg-foreground/[0.06] shrink-0">
      <Icon
        name={projectIconName(props.project.icon, props.project.name)}
        size={16}
        tone="fg"
        color={projectColorValue(props.project.color, colorScheme() === "dark")}
      />
    </View>
  );
}

export function ProjectsSection() {
  const dark = () => colorScheme() === "dark";
  const projects = () => activeProjects();
  const filtered = () => {
    const q = settingsQuery().trim().toLowerCase();
    if (!q) return projects();
    return projects().filter((p) =>
      `${p.name} ${p.githubRepo ?? ""} ${p.localPath ?? ""} ${p.baseBranch ?? ""}`
        .toLowerCase()
        .includes(q),
    );
  };
  const archived = () => {
    const q = settingsQuery().trim().toLowerCase();
    return archivedProjects().filter((p) => p.name.toLowerCase().includes(q));
  };
  effect(() => {
    if (!settingsProjectId()) untracked(() => void loadArchivedProjects());
  });
  const selected = () => projects().find((p) => p.id === settingsProjectId()) ?? null;

  return (
    <View class="gap-4">
      <If when={!selected()}>
        <If when={filtered().length === 0}>
          <SettingsGroup>
            <EmptyState
              title={projects().length === 0 ? "暂无项目" : "没有匹配的项目"}
              detail={projects().length === 0 ? "在左侧栏新建项目后会显示在这里。" : "试试其他关键词"}
            />
          </SettingsGroup>
        </If>

        <If when={filtered().length > 0}>
          <SettingsGroup>
            <Each of={filtered()} key={(p) => p.id}>
              {(p, index) => (
                <SettingsPressRow
                  testID={`settings-project-row-${p().id}`}
                  last={index() === filtered().length - 1}
                  onPress={() => settingsProjectId.set(p().id)}
                >
                  <ProjectTile project={p()} />
                  <View class="flex-1 min-w-0 gap-0.5">
                    <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                      {p().name}
                    </Text>
                    <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                      {projectSubtitle(p())}
                    </Text>
                  </View>
                  <If when={hasRepo(p())}>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <Icon name="git-branch" size={12} tone="muted" />
                      <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                        {formatBaseBranchTriggerLabel(p().baseBranch)}
                      </Text>
                    </View>
                  </If>
                  <Icon name="chevron-right" size={16} tone="muted" />
                </SettingsPressRow>
              )}
            </Each>
          </SettingsGroup>
        </If>

        <If when={archived().length > 0}>
          <SettingsGroup title="已归档">
            <Each of={archived()} key={(p) => p.id}>
              {(p) => (
                <SettingsRow iconBadge={<ProjectTile project={p()} />} label={p().name} description={projectSubtitle(p())}>
                  <MacButton testID={`project-restore-${p().id}`} label="恢复" onPress={() => void restoreProject(p())} />
                </SettingsRow>
              )}
            </Each>
          </SettingsGroup>
        </If>
      </If>

      <If when={selected()}>
        {(project) => (
          <View testID={`project-settings-detail-${project().id}`} class="gap-4">
            <View class="flex-row items-center gap-2.5">
              <BackButton testID="project-settings-back" label="项目" onPress={() => settingsProjectId.set("")} />
              <View class="flex-1 min-w-0 flex-row items-center gap-2">
                <Icon
                  name={projectIconName(project().icon, project().name)}
                  size={16}
                  tone="fg"
                  color={projectColorValue(project().color, dark())}
                />
                <Text class="text-[14px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
                  {project().name}
                </Text>
              </View>
            </View>

            <ProjectNameRow project={project()} />
            <ProjectTextField project={project()} field="description" />
            <ProjectTextField project={project()} field="instructions" />

            <SettingsGroup title="代码仓库">
              <SettingsRow label="仓库来源" description={projectSubtitle(project())} />
              <SettingsRow
                label="目标分支"
                description="任务从该分支开始，完成后也合回该分支。"
              >
                <ProjectBaseBranchPicker project={project} />
              </SettingsRow>
            </SettingsGroup>
            <ProjectArchiveRow project={project()} />
          </View>
        )}
      </If>
    </View>
  );
}
