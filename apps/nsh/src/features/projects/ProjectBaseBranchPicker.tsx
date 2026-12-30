import { effect, signal, Text, View } from "nsh";
import type { CairnProject, ProjectBranchesResponse } from "../../api/types";
import { t } from "../../i18n";
import {
  buildBranchPickerOptions,
  filterBranchPickerOptions,
  formatBaseBranchTriggerLabel,
  nextBaseBranchPatchValue,
} from "../../lib/project-branches";
import { loadProjectBranches, updateProjectBaseBranch } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { LoadingLine } from "../../ui/loading";
import { OptionDetail, OptionRow } from "../../ui/option-row";
import { MacButton, NativePopover, NativePressButton } from "../../ui/primitives";
import { EmptyState, SearchField } from "../../ui/search-field";
import { AppScroll } from "../../ui/app-scroll";

export function ProjectBaseBranchPicker(props: { project: () => CairnProject }) {
  const open = signal(false);
  const query = signal("");
  const loading = signal(false);
  const saveAction = useFallibleAction({ resetOn: () => props.project().id });
  const saving = () => saveAction.pending();
  const loadError = signal<string | null>(null);
  const branchesData = signal<ProjectBranchesResponse | null>(null);
  let loadedProjectId = "";
  let requestSeq = 0;

  const fetchBranches = async (projectId: string) => {
    const seq = ++requestSeq;
    loading.set(true);
    loadError.set(null);
    try {
      const data = await loadProjectBranches(projectId);
      if (seq !== requestSeq) return;
      branchesData.set(data);
    } catch (err) {
      if (seq !== requestSeq) return;
      branchesData.set(null);
      loadError.set(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq) loading.set(false);
    }
  };

  effect(() => {
    const projectId = props.project().id;
    if (!projectId || projectId === loadedProjectId) return;
    loadedProjectId = projectId;
    open.set(false);
    query.set("");
    saveAction.clearError();
    branchesData.set(null);
    void fetchBranches(projectId);
  });

  const options = () => {
    const data = branchesData();
    if (!data) return [];
    return buildBranchPickerOptions(data, props.project().baseBranch);
  };

  const filteredOptions = () => filterBranchPickerOptions(options(), query());

  const triggerLabel = () =>
    formatBaseBranchTriggerLabel(props.project().baseBranch, branchesData()?.defaultBranch);

  const activeError = () => saveAction.error() ?? loadError();

  const pickBranch = async (optionValue: string) => {
    if (saving()) return;
    const projectId = props.project().id;
    const nextValue = nextBaseBranchPatchValue(optionValue);
    const ok = await saveAction.run(() => updateProjectBaseBranch(projectId, nextValue));
    if (ok) {
      open.set(false);
      query.set("");
    }
  };

  return (
    <View class="items-end gap-1">
      <View class="flex-row items-center gap-1.5">
        <NativePopover
          testID="project-base-branch-popover"
          open={open()}
          onOpenChange={(next) => {
            open.set(next);
            if (!next) query.set("");
            if (next && !branchesData() && !loading()) {
              void fetchBranches(props.project().id);
            }
          }}
          zoom={1}
          width={280}
          estimatedHeight={280}
          placement="bottom"
          align="end"
          offset={6}
          trigger={({ measure, toggle, warmAnchor }) => (
            <NativePressButton
              testID={`project-base-branch-trigger-${props.project().id}`}
              active={open()}
              disabled={saving()}
              onHover={warmAnchor}
              onPressDown={toggle}
              accessibilityLabel={t("baseBranch.label", { branch: triggerLabel() })}
              class="h-7 max-w-[220px] rounded-[8px] bg-foreground/[0.06] px-2.5 flex-row items-center gap-1.5 hover:bg-foreground/[0.12]"
            >
              {measure}
              <Icon name="git-branch" size={16} tone="muted" />
              <Text
                class="min-w-0 shrink text-[13px] font-medium text-foreground"
                style={{ numberOfLines: 1 }}
              >
                {saving() ? t("baseBranch.saving") : loading() && !branchesData() ? t("baseBranch.loading") : triggerLabel()}
              </Text>
              <Icon name="chevron-down" size={16} tone="muted" />
            </NativePressButton>
          )}
        >
          <View testID="project-base-branch-panel" class="gap-2 p-2.5">
            <SearchField
              testID="project-base-branch-search"
              value={query()}
              autoFocus
              placeholder={t("baseBranch.searchPlaceholder")}
              onChange={(v) => query.set(v)}
            />
            <If when={loading() && !branchesData()}>
              <View class="px-1 py-2">
                <LoadingLine testID="project-base-branch-loading" label={t("baseBranch.loadingList")} />
              </View>
            </If>
            <If when={loading() ? null : loadError()}>
              {(err) => (
                <View class="px-1 py-2">
                  <InlineError
                    compact
                    message={err()}
                    retryTestID="project-base-branch-popover-retry"
                    retryLabel={t("baseBranch.retry")}
                    onRetry={() => void fetchBranches(props.project().id)}
                  />
                </View>
              )}
            </If>
            <If when={branchesData()}>
              <If when={filteredOptions().length === 0}>
                <EmptyState title={t("baseBranch.emptyTitle")} detail={t("baseBranch.emptyDetail")} />
              </If>
              <If when={filteredOptions().length > 0}>
                <AppScroll fadeEdges class="max-h-[220px]" contentClass="gap-0.5">
                  <Each of={filteredOptions()} key={(opt) => opt.value || "__default__"}>
                    {(opt) => (
                      <OptionRow
                        testID={`project-base-branch-option-${opt().value || "default"}`}
                        icon={<Icon name="git-branch" size={16} tone="muted" />}
                        label={opt().label}
                        selected={opt().isCurrent}
                        trailing={
                          <View class="flex-row items-center gap-1.5">
                            <If when={opt().isDefault}>
                              <OptionDetail text={t("baseBranch.defaultBadge")} />
                            </If>
                            <If when={opt().isCurrent}>
                              <Icon name="check" size={16} tone="fg" />
                            </If>
                          </View>
                        }
                        onPress={() => void pickBranch(opt().value)}
                      />
                    )}
                  </Each>
                </AppScroll>
              </If>
            </If>
          </View>
        </NativePopover>
        <If when={loadError()}>
          <MacButton
            testID="project-base-branch-retry"
            label={t("baseBranch.retry")}
            onPress={() => void fetchBranches(props.project().id)}
          />
        </If>
      </View>
      <If when={activeError()}>
        {(err) => (
          <InlineError
            testID="project-base-branch-error"
            compact
            message={err()}
            onDismiss={() => {
              saveAction.clearError();
              loadError.set(null);
            }}
          />
        )}
      </If>
    </View>
  );
}
