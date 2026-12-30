import { cleanup, signal, Text, View } from "nsh";
import type { CairnProject, CairnThreadPr } from "../../api/types";
import { t } from "../../i18n";
import { isBootstrapPending } from "../../lib/async-list-state";
import { presentRepoKind, projectRepoTarget } from "../../lib/git-settings";
import { activeProjects, bootstrapData, connectionState, openProjectSettings, refreshBootstrapQuiet } from "../../store/app-store";
import { loadWorktrees, saveGitSettingsResult, worktreesOpen } from "../../store/git-settings";
import { ClippedText } from "../../ui/clipped-text";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { GlassIconButton, GlassPillGroup, SettingsGroup, SettingsPressRow, StatusBadge } from "../../ui/primitives";
import { EmptyState } from "../../ui/search-field";
import { ToggleSwitch } from "../../ui/settings-parts";
import { AllWorktrees, WorktreeSettings } from "./Worktrees";

const hasRepo = (p: CairnProject) => p.repoKind === "github" || p.repoKind === "local" || p.repoKind === "hosted";

function ProjectGitRow(props: { project: CairnProject; prs: readonly CairnThreadPr[]; last: boolean }) {
  const active = () => props.prs.filter((pr) => pr.state === "open" || pr.state === "draft").length;
  const count = () => props.project.repositories?.length ?? 0;
  return (
    <SettingsPressRow testID={`git-project-${props.project.id}`} last={props.last} onPress={() => openProjectSettings(props.project.id)}>
      <View class="min-w-0 flex-1 gap-0.5">
        <ClippedText class="text-[13px] font-medium text-foreground" text={props.project.name} />
        <ClippedText class="text-[12px] text-muted-foreground" text={`${projectRepoTarget(props.project) || presentRepoKind(props.project.repoKind)}${count() > 1 ? t("git.extraRepos", { count: count() }) : ""}`} />
      </View>
      <If when={hasRepo(props.project)}>
        <Text class="shrink-0 text-[12px] text-muted-foreground">
          {[props.project.baseBranch?.trim() || "main", active() > 0 && t("git.activePrs", { count: active() })].filter(Boolean).join(" · ")}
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
      <GlassIconButton testID="git-refresh" icon="refresh" accessibilityLabel={t("git.refreshWorktrees")} tooltip={t("git.refreshWorktrees")} tooltipPlacement="bottom" loading={refreshing()} onPress={() => void refresh()} />
    </GlassPillGroup>
  );
}

export function GitSection() {
  const data = () => bootstrapData();
  const settings = () => data()?.gitSettings ?? null;
  const listing = () => Boolean(settings() && worktreesOpen());
  const autoFixPending = signal(false);
  const autoFixError = signal<{ message: string; next: boolean } | null>(null);
  cleanup(() => worktreesOpen.set(false));
  const projects = activeProjects;

  const updateAutoFix = async (autoFixNewPrs: boolean) => {
    if (autoFixPending()) return;
    autoFixPending.set(true);
    autoFixError.set(null);
    const res = await saveGitSettingsResult({ autoFixNewPrs });
    autoFixPending.set(false);
    if (!res.ok) autoFixError.set({ message: res.error, next: autoFixNewPrs });
  };

  return (
    <View class="gap-5">
      <If when={!data()}>
        <SettingsGroup title={t("git.sectionTitle")}>
          <SkeletonRows inGroup count={4} label={t("git.loading")} />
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
                <Text class="text-[13px] font-medium text-foreground">{settings() ? t("git.autoFixDefaultTitle") : t("git.autoFixTitle")}</Text>
                <Text class="text-[12px] text-muted-foreground">
                  {settings() ? t("git.autoFixDefaultDesc") : t("git.autoFixDesc")}
                </Text>
              </View>
              <If when={settings()}>
                {(git) => (
                  <ToggleSwitch
                    testID="git-autofix-toggle"
                    accessibilityLabel={t("git.autoFixDefaultTitle")}
                    checked={git().autoFixNewPrs}
                    disabled={autoFixPending()}
                    onChange={(autoFixNewPrs) => void updateAutoFix(autoFixNewPrs)}
                  />
                )}
              </If>
              <If when={!settings()}>
                <StatusBadge label={t("git.autoFixDefaultBadge")} tone="running" />
              </If>
            </View>
            <If when={autoFixError()}>
              {(err) => (
                <InlineError
                  testID="git-autofix-error"
                  compact
                  class="mb-2"
                  message={err().message}
                  onRetry={() => void updateAutoFix(err().next)}
                  onDismiss={() => autoFixError.set(null)}
                />
              )}
            </If>
          </SettingsGroup>

          <If when={settings()}>{(git) => <WorktreeSettings settings={git()} />}</If>

          <SettingsGroup title={t("git.projectsTitle")}>
            <If when={projects().length === 0 && isBootstrapPending(connectionState(), bootstrapData() !== null)}>
              <View testID="git-projects-loading" class="px-3 py-2">
                <SkeletonRows count={2} label={t("git.projectsLoading")} inGroup />
              </View>
            </If>
            <If when={projects().length === 0 && !isBootstrapPending(connectionState(), bootstrapData() !== null)}>
              <EmptyState title={t("git.emptyProjectsTitle")} detail={t("git.emptyProjectsDetail")} />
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
