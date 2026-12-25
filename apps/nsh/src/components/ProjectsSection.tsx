import { colorScheme, effect, Text, untracked, View } from "nsh";
import type { CairnProject } from "../api/types";
import { t } from "../i18n";
import { isBootstrapPending } from "../lib/async-list-state";
import { formatBaseBranchTriggerLabel } from "../lib/project-branches";
import { projectColorValue } from "../lib/project-colors";
import {
  activeProjects,
  bootstrapData,
  connectionState,
  settingsProjectId,
  settingsQuery,
} from "../store/app-store";
import { archivedProjects, loadArchivedProjects, restoreProject } from "../store/project-settings";
import { Icon, projectIconName } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MacButton, SettingsGroup, SettingsPressRow, SettingsRow } from "../ui/primitives";
import { BackButton } from "../ui/top-bar";
import { EmptyState } from "../ui/search-field";
import { ProjectArchiveRow, ProjectNameRow, ProjectTextField } from "./ProjectDetails";
import { ProjectGitSettings } from "./ProjectGitSettings";
import { ProjectMemories } from "./Memories";

const hasRepo = (p: CairnProject) => Boolean(p.githubRepo || p.localPath || p.repoKind);

function projectSubtitle(project: CairnProject): string | undefined {
  if (project.githubRepo) return project.githubRepo;
  if (project.localPath) return project.localPath;
  if (project.repoKind === "github") return t("projectsSection.kindGithub");
  if (project.repoKind === "local") return t("projectsSection.kindLocal");
  return undefined;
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
        <If when={filtered().length === 0 && isBootstrapPending(connectionState(), bootstrapData() !== null)}>
          <SettingsGroup>
            <View testID="projects-loading" class="px-3 py-2">
              <SkeletonRows count={3} label={t("projectsSection.loading")} inGroup />
            </View>
          </SettingsGroup>
        </If>
        <If when={filtered().length === 0 && !isBootstrapPending(connectionState(), bootstrapData() !== null)}>
          <SettingsGroup>
            <EmptyState
              title={projects().length === 0 ? t("projectsSection.emptyTitle") : t("projectsSection.emptyMatchTitle")}
              detail={projects().length === 0 ? t("projectsSection.emptyDetail") : t("projectsSection.emptyMatchDetail")}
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
                    <If when={projectSubtitle(p())}>
                      {(subtitle) => (
                        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                          {subtitle()}
                        </Text>
                      )}
                    </If>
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
          <SettingsGroup title={t("projectsSection.archivedGroup")}>
            <Each of={archived()} key={(p) => p.id}>
              {(p) => (
                <SettingsRow iconBadge={<ProjectTile project={p()} />} label={p().name} description={projectSubtitle(p())}>
                  <MacButton testID={`project-restore-${p().id}`} label={t("projectsSection.restore")} onPress={() => void restoreProject(p())} />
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
              <BackButton testID="project-settings-back" label={t("projectsSection.backLabel")} onPress={() => settingsProjectId.set("")} />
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
            <ProjectGitSettings project={project()} source={projectSubtitle(project()) ?? ""} />
            <ProjectMemories projectId={project().id} />

            <ProjectArchiveRow project={project()} />
          </View>
        )}
      </If>
    </View>
  );
}
