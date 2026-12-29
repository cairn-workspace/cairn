import { LITERAL_TEXT } from "../../ui/literal-text";
import { signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import type { CairnProject } from "../../api/types";
import { t } from "../../i18n";
import { LANDING_MODE_OPTIONS, normalizeGithubRepoInput, presentLandingMode } from "../../lib/git-settings";
import { bootstrapData, updateProjectGitSettingsResult } from "../../store/app-store";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT, SHEET_TEXTAREA } from "../../ui/fields";
import { MacButton, NativePopover, PopUpButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { ProjectBaseBranchPicker } from "./ProjectBaseBranchPicker";
import { ProjectRepositories } from "./ProjectRepositories";

export function ProjectGitSettings(props: { project: CairnProject; source: string }) {
  const repoOpen = signal(false);
  const repoDraft = signal(props.project.githubRepo ?? "");
  const repoError = signal("");
  const repoCanRetry = signal(false);
  const shipOpen = signal(false);
  const shipDraft = signal(props.project.shipInstruction ?? "");
  const shipError = signal("");
  const patchError = signal<{ message: string; patch: Parameters<typeof updateProjectGitSettingsResult>[1] } | null>(null);
  const busy = signal(false);

  const machines = () => bootstrapData()?.machines ?? [];
  const machineLabel = () => {
    const id = props.project.localMachineId;
    if (!id) return t("projectGit.autoSelect");
    const found = machines().find((m) => m.id === id);
    return found?.name || found?.hostname || id;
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
    patchError.set(null);
    const res = await applyPatch(patch);
    if (res && !res.ok) patchError.set({ message: res.error, patch });
  };

  const submitRepo = async () => {
    const normalized = normalizeGithubRepoInput(repoDraft());
    if (!normalized) {
      repoError.set(t("projectGit.repoFormatError"));
      repoCanRetry.set(false);
      return;
    }
    repoError.set("");
    repoCanRetry.set(false);
    const res = await applyPatch({ githubRepo: normalized });
    if (!res) return;
    if (res.ok) repoOpen.set(false);
    else {
      repoError.set(res.error);
      repoCanRetry.set(true);
    }
  };

  const submitShip = async () => {
    shipError.set("");
    const clean = shipDraft().trim();
    const res = await applyPatch({ shipInstruction: clean ? clean : null });
    if (!res) return;
    if (res.ok) shipOpen.set(false);
    else shipError.set(res.error);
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
                repoCanRetry.set(false);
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
                  repoCanRetry.set(false);
                }}
                placeholder="owner/repo"
                class={`${SHEET_INPUT} font-mono`}
              />
              <If when={repoError()}>
                <InlineError
                  testID={`git-repo-error-${props.project.id}`}
                  compact
                  message={repoError()}
                  onRetry={repoCanRetry() ? () => void submitRepo() : undefined}
                  onDismiss={() => {
                    repoError.set("");
                    repoCanRetry.set(false);
                  }}
                />
              </If>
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
                shipError.set("");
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
                  shipError.set("");
                }}
                placeholder={t("projectGit.mergeInstructionsPlaceholder")}
                style={{ borderCurve: "continuous" }}
                class={`min-h-[96px] max-h-[220px] ${SHEET_TEXTAREA}`}
              />
              <If when={shipError()}>
                <InlineError
                  testID={`git-ship-error-${props.project.id}`}
                  compact
                  message={shipError()}
                  onRetry={() => void submitShip()}
                  onDismiss={() => shipError.set("")}
                />
              </If>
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
      <If when={patchError()}>
        {(err) => (
          <InlineError
            testID={`git-settings-error-${props.project.id}`}
            compact
            class="mb-2"
            message={err().message}
            onRetry={() => void applyInlinePatch(err().patch)}
            onDismiss={() => patchError.set(null)}
          />
        )}
      </If>
      </SettingsGroup>
    </View>
  );
}
