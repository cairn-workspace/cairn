import { LITERAL_TEXT } from "../../ui/literal-text";
import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { CairnProject } from "../../api/types";
import { t } from "../../i18n";
import { LANDING_MODE_OPTIONS, normalizeGithubRepoInput, presentLandingMode } from "../../lib/git-settings";
import {
  evaluateRunnerSwitchWarning,
  resolveActiveRunnerModel,
  runnerSwitchWarningAction,
  runnerSwitchWarningMessage,
} from "../../lib/runner-precheck";
import { bootstrapData, openSettings, selectedModelChoice, updateProjectGitSettingsResult } from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { SHEET_INPUT, SHEET_TEXTAREA } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { MacButton, NativePopover, PopUpButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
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
  const isPreferredRunnerMode = () => Boolean(props.project.repositories) || props.project.repoKind === "github";
  const machineNameOf = (id: string) => {
    const found = machines().find((m) => m.id === id);
    return found?.name || found?.hostname || id;
  };
  const machineLabel = () => {
    const id = props.project.localMachineId;
    if (!id) return t("projectGit.autoSelect");
    return machineNameOf(id);
  };
  const followTeamDefaultLabel = () => {
    const defaultId = bootstrapData()?.defaultMachineId;
    if (!defaultId) return t("projectGit.followTeamDefault");
    const found = machines().find((m) => m.id === defaultId);
    const name = found?.name || found?.hostname;
    return name ? t("projectGit.followTeamDefaultWithName", { name }) : t("projectGit.followTeamDefault");
  };
  const preferredMachineLabel = () => {
    const id = props.project.preferredMachineId;
    if (!id) return followTeamDefaultLabel();
    return machineNameOf(id);
  };
  const runnerWarning = () => {
    const id = isPreferredRunnerMode()
      ? (props.project.preferredMachineId ?? null)
      : (props.project.localMachineId ?? null);
    if (!id) return null;
    const data = bootstrapData();
    return evaluateRunnerSwitchWarning({
      machine: machines().find((m) => m.id === id) ?? null,
      activeModel: resolveActiveRunnerModel({
        project: props.project,
        selectedModel: selectedModelChoice(),
        bootstrap: data,
      }),
      configuredProviders: data?.providers?.providers,
    });
  };

  const applyPatch = async (patch: Parameters<typeof updateProjectGitSettingsResult>[1]) => {
    if (busy()) return null;
    busy.set(true);
    try {
      return await updateProjectGitSettingsResult(props.project.id, patch);
    } finally {
      busy.set(false);
    }
  };

  const applyInlinePatch = async (patch: Parameters<typeof updateProjectGitSettingsResult>[1]) => {
    await applyPatch(patch);
  };

  const submitRepo = async () => {
    const normalized = normalizeGithubRepoInput(repoDraft());
    if (!normalized) {
      repoError.set(t("projectGit.repoFormatError"));
      return;
    }
    repoError.set("");
    const res = await applyPatch({ githubRepo: normalized });
    if (!res) return;
    if (res.ok) repoOpen.set(false);
  };

  const submitShip = async () => {
    const clean = shipDraft().trim();
    const res = await applyPatch({ shipInstruction: clean ? clean : null });
    if (!res) return;
    if (res.ok) shipOpen.set(false);
  };

  return (
    <View class="gap-4">
      <If when={props.project.repositories}>
        {(repositories) => (
          <SettingsGroup title={t("projectGit.repoGroup")}>
            <ProjectRepositories project={props.project} repositories={repositories()} />
          </SettingsGroup>
        )}
      </If>
      <SettingsGroup title={props.project.repositories ? t("projectGit.branchMergeGroup") : t("projectGit.repoGroup")}>
      <If when={!props.project.repositories && props.project.repoKind !== "github"}>
        <SettingsRow label={t("projectGit.folderLabel")} description={props.source} />
      </If>
      <If when={!props.project.repositories && props.project.repoKind === "local" && machines().length > 0}>
        <SettingsRow label={t("projectGit.runnerLabel")} description={t("projectGit.runnerDesc")}>
          <PopUpButton
            testID={`git-local-machine-${props.project.id}`}
            accessibilityLabel={t("projectGit.runnerA11y", { name: props.project.name })}
            value={machineLabel()}
            disabled={busy()}
            items={() => [
              {
                label: t("projectGit.autoSelect"),
                checked: !props.project.localMachineId,
                onSelect: () => {
                  void applyInlinePatch({ localMachineId: null });
                },
              },
              ...machines().map((m) => ({
                label: m.name || m.hostname || m.id,
                checked: props.project.localMachineId === m.id,
                onSelect: () => {
                  void applyInlinePatch({ localMachineId: m.id });
                },
              })),
            ]}
          />
        </SettingsRow>
      </If>

      <If when={isPreferredRunnerMode() && machines().length > 0}>
        <SettingsRow label={t("projectGit.preferredRunnerLabel")} description={t("projectGit.preferredRunnerDesc")}>
          <PopUpButton
            testID={`git-preferred-machine-${props.project.id}`}
            accessibilityLabel={t("projectGit.preferredRunnerA11y", { name: props.project.name })}
            value={preferredMachineLabel()}
            disabled={busy()}
            items={() => [
              {
                label: followTeamDefaultLabel(),
                checked: !props.project.preferredMachineId,
                onSelect: () => {
                  void applyInlinePatch({ preferredMachineId: null });
                },
              },
              ...machines().map((m) => ({
                label: m.name || m.hostname || m.id,
                checked: props.project.preferredMachineId === m.id,
                onSelect: () => {
                  void applyInlinePatch({ preferredMachineId: m.id });
                },
              })),
            ]}
          />
        </SettingsRow>
      </If>
      <If when={runnerWarning()}>
        {(warning) => {
          const action = runnerSwitchWarningAction(warning(), openSettings);
          return (
            <View class="px-3.5 pb-2.5">
              <View
                testID={`git-runner-warning-${props.project.id}`}
                role="status"
                style={{ borderCurve: "continuous" }}
                class="flex-row items-center gap-2 rounded-lg bg-status-waiting-soft px-3 py-2"
              >
                <Icon name="info" size={15} tone="waiting" />
                <Text class="min-w-0 flex-1 text-[12px] leading-[17px] text-status-waiting">
                  {runnerSwitchWarningMessage(warning(), "project")}
                </Text>
                <MacButton
                  testID={`git-runner-warning-action-${props.project.id}`}
                  label={action.label}
                  onPress={action.onPress}
                />
              </View>
            </View>
          );
        }}
      </If>
      <If when={!props.project.repositories && props.project.repoKind === "github"}>
        <SettingsRow label={t("projectGit.githubRepoLabel")} description={props.source}>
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
                  label={t("projectGit.editRepo")}
                  disabled={busy()}
                  onPress={toggle}
                />
              </View>
            )}
          >
            <View class="p-3.5 gap-2.5">
              <Text class="text-[13px] font-semibold text-foreground">{t("projectGit.editRepoTitle")}</Text>
              <Input
                {...LITERAL_TEXT} testID={`git-repo-input-${props.project.id}`}
                value={repoDraft()}
                onChange={(e) => {
                  repoDraft.set(e.value);
                  repoError.set("");
                }}
                placeholder="owner/repo"
                class={`${SHEET_INPUT} font-mono`}
              />
              <InlineErrorSlot slotTestID={`git-repo-error-slot-${props.project.id}`} testID={`git-repo-error-${props.project.id}`} compact message={repoError() || null} onDismiss={() => repoError.set("")} />
              <View class="flex-row justify-end gap-2">
                <MacButton label={t("projectDetails.cancel")} onPress={() => repoOpen.set(false)} />
                <MacButton
                  testID={`git-repo-save-${props.project.id}`}
                  variant="primary"
                  label={t("projectDetails.save")}
                  busy={busy()}
                  onPress={() => void submitRepo()}
                />
              </View>
            </View>
          </NativePopover>
        </SettingsRow>
      </If>
      <SettingsRow label={t("projectGit.baseBranchLabel")} description={props.project.repositories ? t("projectGit.baseBranchDescMulti") : t("projectGit.baseBranchDescSingle")}>
        <ProjectBaseBranchPicker project={() => props.project} />
      </SettingsRow>
      <SettingsRow label={t("projectGit.deliveryLabel")} description={t("projectGit.deliveryDesc")}>
        <PopUpButton
          testID={`git-landing-mode-${props.project.id}`}
          accessibilityLabel={t("projectGit.deliveryA11y", { name: props.project.name })}
          value={presentLandingMode(props.project.landingMode)}
          disabled={busy()}
          items={() =>
            LANDING_MODE_OPTIONS.map((opt) => ({
              label: opt.label,
              checked: (props.project.landingMode ?? "branch") === opt.id,
              onSelect: () => {
                void applyInlinePatch({ landingMode: opt.id });
              },
            }))
          }
        />
      </SettingsRow>

      <If when={props.project.shipInstruction?.trim()}>
        <SettingsRow
          label={t("projectGit.mergeInstructionsLabel")}
          description={props.project.shipInstruction?.trim()}
        >
          <NativePopover
            testID={`git-ship-popover-${props.project.id}`}
            open={shipOpen()}
            onOpenChange={(next) => {
              shipOpen.set(next);
              if (next) {
                shipDraft.set(props.project.shipInstruction ?? "");
              }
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
                  label={t("projectGit.edit")}
                  disabled={busy()}
                  onPress={toggle}
                />
              </View>
            )}
          >
            <View class="p-3.5 gap-2.5">
              <View class="gap-0.5">
                <Text class="text-[13px] font-semibold text-foreground">{t("projectGit.mergeInstructionsLabel")}</Text>
                <Text class="text-[12px] text-muted-foreground">{t("projectGit.mergeInstructionsHint")}</Text>
              </View>
              <Input
                testID={`git-ship-input-${props.project.id}`}
                accessibilityLabel={t("projectGit.mergeInstructionsLabel")}
                autoFocus
                multiline
                value={shipDraft()}
                onChange={(e) => {
                  shipDraft.set(e.value);
                }}
                placeholder={t("projectGit.mergeInstructionsPlaceholder")}
                style={{ borderCurve: "continuous" }}
                class={`min-h-[96px] max-h-[220px] ${SHEET_TEXTAREA}`}
              />
              <View class="flex-row justify-end gap-2">
                <MacButton label={t("projectDetails.cancel")} onPress={() => shipOpen.set(false)} />
                <MacButton
                  testID={`git-ship-save-${props.project.id}`}
                  variant="primary"
                  label={t("projectDetails.save")}
                  busy={busy()}
                  onPress={() => void submitShip()}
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
