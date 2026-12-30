import { colorScheme, effect, signal, Text, untracked, View } from "nsh";
import type { CairnProject } from "../../api/types";
import { t } from "../../i18n";
import { isBootstrapPending } from "../../lib/async-list-state";
import { formatBaseBranchTriggerLabel } from "../../lib/project-branches";
import { projectColorValue } from "../../lib/project-colors";
import {
  activeProjects,
  bootstrapData,
  connectionState,
  settingsProjectId,
  settingsQuery,
} from "../../store/app-store";
import { isPhone } from "../../lib/phone";
import { archivedProjects, deleteProjectPermanentlyResult, loadArchivedProjects, restoreProjectResult } from "../../store/project-settings";
import { InlineError } from "../../ui/feedback";
import { AppSheet } from "../../ui/app-sheet";
import { ClippedText } from "../../ui/clipped-text";
import { Icon, projectIconName } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsPressRow, SettingsRow } from "../../ui/primitives";
import { BackButton } from "../../ui/top-bar";
import { EmptyState } from "../../ui/search-field";
import { ProjectArchiveRow, ProjectNameRow, ProjectTextField } from "./ProjectDetails";
import { ProjectGitSettings } from "./ProjectGitSettings";
import { ProjectMemories } from "../settings/Memories";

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
  const pendingDelete = signal<CairnProject | null>(null);
  const deleting = signal(false);
  const deleteError = signal<string | null>(null);
  const restoringId = signal<string | null>(null);
  const restoreError = signal<{ project: CairnProject; message: string } | null>(null);
  const openDeleteSheet = (project: CairnProject) => {
    deleteError.set(null);
    pendingDelete.set(project);
  };
  const closeDeleteSheet = () => {
    if (deleting()) return;
    deleteError.set(null);
    pendingDelete.set(null);
  };
  const confirmPermanentDelete = async () => {
    const target = pendingDelete();
    if (!target || deleting()) return;
    deleting.set(true);
    deleteError.set(null);
    try {
      const res = await deleteProjectPermanentlyResult(target);
      if (res.ok) pendingDelete.set(null);
      else deleteError.set(res.error);
    } finally {
      deleting.set(false);
    }
  };
  const handleRestore = async (project: CairnProject) => {
    if (restoringId() !== null) return;
    restoringId.set(project.id);
    restoreError.set(null);
    try {
      const res = await restoreProjectResult(project);
      if (!res.ok) restoreError.set({ project, message: res.error });
    } finally {
      restoringId.set(null);
    }
  };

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
                    <ClippedText class="text-[13px] font-medium text-foreground" text={p().name} />
                    <If when={projectSubtitle(p())}>
                      {(subtitle) => (
                        <ClippedText class="text-[12px] text-muted-foreground" text={subtitle()} />
                      )}
                    </If>
                  </View>
                  <If when={hasRepo(p())}>
                    <View class="shrink-0 flex-row items-center gap-1.5">
                      <Icon name="git-branch" size={12} tone="muted" />
                      <ClippedText class="text-[12px] text-muted-foreground" text={formatBaseBranchTriggerLabel(p().baseBranch)} />
                    </View>
                  </If>
                  <Icon name="chevron-right" size={16} tone="muted" />
                </SettingsPressRow>
              )}
            </Each>
            <If when={restoreError()}>
              {(err) => (
                <View class="px-3 pb-2">
                  <InlineError
                    testID="project-restore-error"
                    message={err().message}
                    onRetry={() => void handleRestore(err().project)}
                    onDismiss={() => restoreError.set(null)}
                  />
                </View>
              )}
            </If>
          </SettingsGroup>
        </If>

        <If when={archived().length > 0}>
          <SettingsGroup title={t("projectsSection.archivedGroup")}>
            <Each of={archived()} key={(p) => p.id}>
              {(p) =>
                isPhone ? (
                  <View class="gap-2.5 border-b-[0.5px] border-hairline py-2.5 last:border-b-0">
                    <View class="flex-row items-center gap-3">
                      <ProjectTile project={p()} />
                      <View class="flex-1 min-w-0 gap-0.5">
                        <ClippedText class="text-[14px] font-medium text-foreground" text={p().name} />
                        <If when={projectSubtitle(p())}>
                          {(subtitle) => <ClippedText class="text-[12px] text-muted-foreground" text={subtitle()} />}
                        </If>
                      </View>
                    </View>
                    <View class="flex-row items-center justify-end gap-2">
                      <MacButton testID={`project-restore-${p().id}`} label={t("projectsSection.restore")} busy={restoringId() === p().id} disabled={restoringId() !== null} onPress={() => void handleRestore(p())} />
                      <MacButton
                        testID={`project-delete-permanent-${p().id}`}
                        label={t("projectsSection.deletePermanently")}
                        labelClass="text-destructive"
                        disabled={restoringId() === p().id}
                        onPress={() => openDeleteSheet(p())}
                      />
                    </View>
                  </View>
                ) : (
                  <SettingsRow iconBadge={<ProjectTile project={p()} />} label={p().name} description={projectSubtitle(p())}>
                    <MacButton testID={`project-restore-${p().id}`} label={t("projectsSection.restore")} busy={restoringId() === p().id} disabled={restoringId() !== null} onPress={() => void handleRestore(p())} />
                    <MacButton
                      testID={`project-delete-permanent-${p().id}`}
                      label={t("projectsSection.deletePermanently")}
                      labelClass="text-destructive"
                      disabled={restoringId() === p().id}
                        onPress={() => openDeleteSheet(p())}
                    />
                  </SettingsRow>
                )
              }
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
                <ClippedText class="text-[14px] font-semibold text-foreground" text={project().name} />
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
      <AppSheet
        testID="project-delete-sheet"
        open={pendingDelete() !== null}
        label={t("projectsSection.deletePermanently")}
        width={400}
        onClose={closeDeleteSheet}
      >
        <If when={pendingDelete()}>
          {(target) => (
            <View class="gap-3">
              <Text class="text-[15px] font-semibold text-foreground">
                {t("projectsSection.deleteConfirmTitle", { name: target().name })}
              </Text>
              <Text class="text-[13px] leading-[18px] text-muted-foreground">
                {t("projectsSection.deleteConfirmDesc")}
              </Text>
              <If when={deleteError()}>
                {(msg) => (
                  <InlineError
                    testID="project-delete-error"
                    message={msg()}
                    onRetry={() => void confirmPermanentDelete()}
                  />
                )}
              </If>
              <View class="mt-2 flex-row items-center justify-end gap-2">
                <MacButton
                  testID="project-delete-sheet-cancel"
                  label={t("projectsSection.cancel")}
                  disabled={deleting()}
                  onPress={closeDeleteSheet}
                />
                <MacButton
                  testID="project-delete-sheet-confirm"
                  label={t("projectsSection.deletePermanently")}
                  labelClass="text-destructive font-semibold"
                  busy={deleting()}
                  onPress={() => void confirmPermanentDelete()}
                />
              </View>
            </View>
          )}
        </If>
      </AppSheet>
    </View>
  );
}
