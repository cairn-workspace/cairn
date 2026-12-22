import { effect, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { CairnProject, CairnThreadPr } from "../api/types";
import {
  LANDING_MODE_OPTIONS,
  matchesGitQuery,
  mergeBranchOptions,
  normalizeGithubRepoInput,
  presentAutoFixStatus,
  presentCheckSummary,
  presentLandingMode,
  presentRepoKind,
  projectRepoTarget,
} from "../lib/git-settings";
import {
  activeProjects,
  bootstrapData,
  loadProjectBranchNames,
  projectBranches,
  refreshBootstrapQuiet,
  selectView,
  settingsOpen,
  settingsQuery,
  updateProjectGitSettings,
} from "../store/app-store";
import { SkeletonRows } from "../ui/loading";
import {
  GlassIconButton,
  GlassPillGroup,
  MacButton,
  NativePopover,
  PopUpButton,
  SettingsGroup,
  SettingsRow,
  StatusBadge,
} from "../ui/primitives";
import { EmptyState } from "../ui/search-field";
import { SHEET_INPUT } from "../ui/fields";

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

function ProjectGitCard(props: { project: CairnProject; projectPrs: readonly CairnThreadPr[] }) {
  const repoOpen = signal(false);
  const repoDraft = signal(props.project.githubRepo ?? "");
  const repoError = signal("");
  const shipOpen = signal(false);
  const shipDraft = signal(props.project.shipInstruction ?? "");
  const busy = signal(false);

  const machines = () => bootstrapData()?.machines ?? [];
  const hasRepo = () =>
    props.project.repoKind === "github" ||
    props.project.repoKind === "local" ||
    props.project.repoKind === "hosted";
  const target = () => projectRepoTarget(props.project);
  const branchOptions = () => mergeBranchOptions(props.project.baseBranch, projectBranches()[props.project.id]);
  const activePrCount = () =>
    props.projectPrs.filter((pr) => pr.state === "open" || pr.state === "draft").length;
  const machineLabel = () => {
    const id = props.project.localMachineId;
    if (!id) return "自动选择";
    const found = machines().find((m) => m.id === id);
    return found?.name || found?.hostname || id;
  };

  const applyPatch = async (patch: Parameters<typeof updateProjectGitSettings>[1]) => {
    busy.set(true);
    try {
      return await updateProjectGitSettings(props.project.id, patch);
    } finally {
      busy.set(false);
    }
  };

  return (
    <View testID={`git-project-${props.project.id}`} class="py-3 gap-2 border-b-[0.5px] border-hairline last:border-b-0">
      <View class="flex-row items-center justify-between gap-2">
        <View class="flex-1 min-w-0 gap-0.5">
          <View class="flex-row items-center gap-2">
            <Text class="text-[13px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {props.project.name}
            </Text>
            <StatusBadge
              label={presentRepoKind(props.project.repoKind)}
              tone={hasRepo() ? "neutral" : "waiting"}
            />
          </View>
          <If when={target()}>
            <Text class="text-[12px] font-mono text-muted-foreground" style={{ numberOfLines: 1 }}>
              {target()}
            </Text>
          </If>
        </View>
        <If when={hasRepo()}>
          <StatusBadge
            label={activePrCount() > 0 ? `AutoFix · ${activePrCount()} 个活跃 PR` : "AutoFix 默认开启"}
            tone="running"
          />
        </If>
      </View>

      <If when={!hasRepo()}>
        <Text class="text-[12px] text-muted-foreground">
          当前项目未关联 Git 仓库，可在新建或配置仓库后管理分支与交付方式。
        </Text>
      </If>

      <If when={hasRepo()}>
        <View class="gap-1">
          <SettingsRow label="目标分支" description="任务创建分支与合并时的默认基准分支。">
            <PopUpButton
              testID={`git-base-branch-${props.project.id}`}
              accessibilityLabel={`${props.project.name} 目标分支`}
              value={props.project.baseBranch?.trim() || "main"}
              disabled={busy()}
              items={() =>
                branchOptions().map((branch) => ({
                  label: branch,
                  checked: (props.project.baseBranch?.trim() || "main") === branch,
                  onSelect: () => {
                    void applyPatch({ baseBranch: branch });
                  },
                }))
              }
            />
          </SettingsRow>

          <SettingsRow label="交付方式" description="选择任务在独立分支交付还是直接合入目标分支。">
            <PopUpButton
              testID={`git-landing-mode-${props.project.id}`}
              accessibilityLabel={`${props.project.name} 交付方式`}
              value={presentLandingMode(props.project.landingMode)}
              disabled={busy()}
              items={() =>
                LANDING_MODE_OPTIONS.map((opt) => ({
                  label: opt.label,
                  checked: (props.project.landingMode ?? "branch") === opt.id,
                  onSelect: () => {
                    void applyPatch({ landingMode: opt.id });
                  },
                }))
              }
            />
          </SettingsRow>

          <If when={props.project.repoKind === "local" && machines().length > 0}>
            <SettingsRow label="执行机" description="本地文件夹所在的执行机。">
              <PopUpButton
                testID={`git-local-machine-${props.project.id}`}
                accessibilityLabel={`${props.project.name} 执行机`}
                value={machineLabel()}
                disabled={busy()}
                items={() => [
                  {
                    label: "自动选择",
                    checked: !props.project.localMachineId,
                    onSelect: () => {
                      void applyPatch({ localMachineId: null });
                    },
                  },
                  ...machines().map((m) => ({
                    label: m.name || m.hostname || m.id,
                    checked: props.project.localMachineId === m.id,
                    onSelect: () => {
                      void applyPatch({ localMachineId: m.id });
                    },
                  })),
                ]}
              />
            </SettingsRow>
          </If>

          <If when={props.project.repoKind === "github"}>
            <SettingsRow label="GitHub 仓库" description="以 owner/repo 形式关联的远端仓库。">
              <NativePopover
                testID={`git-repo-popover-${props.project.id}`}
                open={repoOpen()}
                onOpenChange={(next) => {
                  repoOpen.set(next);
                  if (next) {
                    repoDraft.set(props.project.githubRepo ?? "");
                    repoError.set("");
                  }
                }}
                zoom={1}
                width={320}
                estimatedHeight={150}
                placement="bottom"
                align="end"
                offset={6}
                trigger={({ measure, toggle }) => (
                  <View class="relative">
                    {measure}
                    <MacButton
                      testID={`git-edit-repo-${props.project.id}`}
                      label="修改仓库…"
                      disabled={busy()}
                      onPress={toggle}
                    />
                  </View>
                )}
              >
                <View class="p-3.5 gap-2.5">
                  <Text class="text-[13px] font-semibold text-foreground">修改 GitHub 仓库</Text>
                  <Input
                    testID={`git-repo-input-${props.project.id}`}
                    value={repoDraft()}
                    onChange={(e) => {
                      repoDraft.set(e.value);
                      repoError.set("");
                    }}
                    placeholder="owner/repo"
                    class={`${SHEET_INPUT} font-mono`}
                  />
                  <If when={repoError()}>
                    <Text class="text-[11px] text-status-error">{repoError()}</Text>
                  </If>
                  <View class="flex-row justify-end gap-2">
                    <MacButton label="取消" onPress={() => repoOpen.set(false)} />
                    <MacButton
                      testID={`git-repo-save-${props.project.id}`}
                      variant="primary"
                      label="保存"
                      busy={busy()}
                      onPress={() => {
                        const normalized = normalizeGithubRepoInput(repoDraft());
                        if (!normalized) {
                          repoError.set("格式应为 owner/repo");
                          return;
                        }
                        void applyPatch({ githubRepo: normalized }).then((ok) => {
                          if (ok) repoOpen.set(false);
                        });
                      }}
                    />
                  </View>
                </View>
              </NativePopover>
            </SettingsRow>
          </If>

          <SettingsRow
            label="合并说明"
            description={props.project.shipInstruction?.trim() || "留空时按仓库默认方式合并。"}
          >
            <NativePopover
              testID={`git-ship-popover-${props.project.id}`}
              open={shipOpen()}
              onOpenChange={(next) => {
                shipOpen.set(next);
                if (next) shipDraft.set(props.project.shipInstruction ?? "");
              }}
              zoom={1}
              width={340}
              estimatedHeight={150}
              placement="bottom"
              align="end"
              offset={6}
              trigger={({ measure, toggle }) => (
                <View class="relative">
                  {measure}
                  <MacButton
                    testID={`git-edit-ship-${props.project.id}`}
                    label="编辑…"
                    disabled={busy()}
                    onPress={toggle}
                  />
                </View>
              )}
            >
              <View class="p-3.5 gap-2.5">
                <Text class="text-[13px] font-semibold text-foreground">合并说明</Text>
                <Input
                  testID={`git-ship-input-${props.project.id}`}
                  value={shipDraft()}
                  onChange={(e) => shipDraft.set(e.value)}
                  placeholder="留空按默认方式合并"
                  class={SHEET_INPUT}
                />
                <View class="flex-row justify-end gap-2">
                  <MacButton label="取消" onPress={() => shipOpen.set(false)} />
                  <MacButton
                    testID={`git-ship-save-${props.project.id}`}
                    variant="primary"
                    label="保存"
                    busy={busy()}
                    onPress={() => {
                      const clean = shipDraft().trim();
                      void applyPatch({ shipInstruction: clean ? clean : null }).then((ok) => {
                        if (ok) shipOpen.set(false);
                      });
                    }}
                  />
                </View>
              </View>
            </NativePopover>
          </SettingsRow>
        </View>
      </If>
    </View>
  );
}

const refreshing = signal(false);

export function GitPageActions() {
  const refresh = async () => {
    refreshing.set(true);
    try {
      await refreshBootstrapQuiet();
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
  const projects = () =>
    activeProjects().filter((p) =>
      matchesGitQuery(query(), [p.name, p.githubRepo, p.localPath, p.repoName, p.baseBranch]),
    );
  const todoIds = () => new Set((data()?.todos ?? []).map((t) => t.id));
  const prs = () =>
    (data()?.prs ?? []).filter(
      (pr) =>
        !pr.dismissed &&
        matchesGitQuery(query(), [pr.repo, `#${pr.number}`, pr.title, pr.branch, pr.base]),
    );

  effect(() => {
    for (const p of activeProjects()) {
      if (p.repoKind === "github" || p.repoKind === "local" || p.repoKind === "hosted") {
        void loadProjectBranchNames(p.id);
      }
    }
  });

  return (
    <View class="gap-5">
      <If when={!data()}>
        <SettingsGroup title="Git 与 AutoFix">
          <SkeletonRows inGroup count={4} label="加载 Git 与 AutoFix 设置" />
        </SettingsGroup>
      </If>

      <If when={Boolean(data())}>
        <View class="gap-5">
          <SettingsGroup title={prs().length > 0 ? `AutoFix · ${prs().length} 个任务 PR` : "AutoFix"}>
            <View testID="git-autofix-summary" class="py-3 flex-row items-center gap-3">
              <View class="flex-1 min-w-0 gap-0.5">
                <Text class="text-[13px] font-medium text-foreground">PR 检查失败自动修复</Text>
                <Text class="text-[12px] text-muted-foreground">
                  任务的 PR 检查失败时自动修复，连续失败太多次会暂停。
                </Text>
              </View>
              <StatusBadge label="默认开启" tone="running" />
            </View>

            <If when={prs().length === 0}>
              <View class="py-3">
                <Text class="text-[12px] text-muted-foreground">
                  {query().trim()
                    ? "没有匹配当前搜索词的任务 PR。"
                    : "暂无活跃任务 PR，任务创建 PR 后会自动进入 AutoFix 监听。"}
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

          <SettingsGroup title="仓库设置">
            <If when={projects().length === 0}>
              <EmptyState
                title={query().trim() ? "没有匹配的项目" : "暂无项目"}
                detail={
                  query().trim()
                    ? "换个关键词试试，或清空搜索词查看全部项目。"
                    : "新建并关联本地文件夹或 GitHub 仓库后，可在这里查看与修改 Git 设置。"
                }
              />
            </If>

            <Each of={projects()} key={(p) => p.id}>
              {(p) => (
                <ProjectGitCard
                  project={p()}
                  projectPrs={(data()?.prs ?? []).filter((pr) => pr.projectId === p().id && !pr.dismissed)}
                />
              )}
            </Each>
          </SettingsGroup>
        </View>
      </If>
    </View>
  );
}
