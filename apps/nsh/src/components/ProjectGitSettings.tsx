import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { CairnProject } from "../api/types";
import { LANDING_MODE_OPTIONS, normalizeGithubRepoInput, presentLandingMode } from "../lib/git-settings";
import { bootstrapData, updateProjectGitSettings } from "../store/app-store";
import { SHEET_INPUT, SHEET_TEXTAREA } from "../ui/fields";
import { MacButton, NativePopover, PopUpButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { ProjectBaseBranchPicker } from "./ProjectBaseBranchPicker";
import { ProjectRepositories } from "./ProjectRepositories";

export function ProjectGitSettings(props: { project: CairnProject; source: string }) {
  const repoOpen = signal(false);
  const repoDraft = signal(props.project.githubRepo ?? "");
  const repoError = signal("");
  const shipOpen = signal(false);
  const shipDraft = signal(props.project.shipInstruction ?? "");
  const busy = signal(false);

  const machines = () => bootstrapData()?.machines ?? [];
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
    <View class="gap-4">
      <If when={props.project.repositories}>
        {(repositories) => (
          <SettingsGroup title="代码仓库">
            <ProjectRepositories project={props.project} repositories={repositories()} />
          </SettingsGroup>
        )}
      </If>
      <SettingsGroup title={props.project.repositories ? "分支与合并" : "代码仓库"}>
      <If when={!props.project.repositories && props.project.repoKind !== "github"}>
        <SettingsRow label="文件夹" description={props.source} />
      </If>
      <If when={!props.project.repositories && props.project.repoKind === "local" && machines().length > 0}>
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

      <If when={!props.project.repositories && props.project.repoKind === "github"}>
        <SettingsRow label="GitHub 仓库" description={props.source}>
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
      <SettingsRow label="目标分支" description={props.project.repositories ? "默认仓库的分支。新任务从这里拉出代码，做完也合回这里。" : "新任务从这个分支拉出代码，做完也合回这里。"}>
        <ProjectBaseBranchPicker project={() => props.project} />
      </SettingsRow>
      <SettingsRow label="交付方式" description="任务分支：做完停在自己的分支上，等你合并。目标分支：做完直接合进去。">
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

      <If when={props.project.shipInstruction?.trim()}>
        <SettingsRow
          label="合并说明"
          description={props.project.shipInstruction?.trim()}
        >
          <NativePopover
            testID={`git-ship-popover-${props.project.id}`}
            open={shipOpen()}
            onOpenChange={(next) => {
              shipOpen.set(next);
              if (next) shipDraft.set(props.project.shipInstruction ?? "");
            }}
            zoom={1}
            width={400}
            estimatedHeight={218}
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
              <View class="gap-0.5">
                <Text class="text-[13px] font-semibold text-foreground">合并说明</Text>
                <Text class="text-[12px] text-muted-foreground">你说「合并」时，任务会照着这里做。</Text>
              </View>
              <Input
                testID={`git-ship-input-${props.project.id}`}
                accessibilityLabel="合并说明"
                autoFocus
                multiline
                value={shipDraft()}
                onChange={(e) => shipDraft.set(e.value)}
                placeholder="例如：等 CI 全绿后用 squash 合并，标题写清改了什么。"
                style={{ borderCurve: "continuous" }}
                class={`min-h-[96px] max-h-[220px] ${SHEET_TEXTAREA}`}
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
      </If>
      </SettingsGroup>
    </View>
  );
}
