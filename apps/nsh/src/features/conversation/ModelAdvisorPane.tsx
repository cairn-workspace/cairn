import { computed, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  type AdvisorStrategy,
  type CandidateModelInput,
  recommendForTask,
} from "../../../../../packages/shared/src/models/model-profiles";
import { getLocale, t } from "../../i18n";
import { defaultEffortFor, effortDisplayLabel } from "../../lib/format";
import { modelQuotaHealth } from "../../lib/model-quota";
import {
  applyFavoriteModelsPresetResult,
  bootstrapData,
  pickableModelGroups,
  showToast,
} from "../../store/app-store";
import { SHEET_INPUT } from "../../ui/fields";
import { Icon, ModelMark } from "../../ui/icons";
import { SegmentedControl } from "../../ui/option-row";
import { MacButton, Tag } from "../../ui/primitives";
import { FILL } from "../../ui/surface-tokens";
import type { PickedModelOption } from "./ModelPickerControl";

const SCENARIO_PRESETS = [
  {
    id: "bugfix",
    labelKey: "modelPicker.advisorChipBugfix",
    zhPrompt: "修复设置页一个文案错别字并微调间距",
    enPrompt: "Fix a typo and tweak spacing in Settings",
  },
  {
    id: "ui",
    labelKey: "modelPicker.advisorChipUi",
    zhPrompt: "照着截图实现新的前端页面并对齐配色",
    enPrompt: "Build a frontend UI page matching a screenshot",
  },
  {
    id: "long",
    labelKey: "modelPicker.advisorChipLong",
    zhPrompt: "通读 5 万行老项目源码梳理依赖与重构风险",
    enPrompt: "Read a large legacy repo to map dependencies and risks",
  },
  {
    id: "multi",
    labelKey: "modelPicker.advisorChipMulti",
    zhPrompt: "跨前后端开发带权限的新设置页并做独立审查",
    enPrompt: "Build a full-stack settings feature with independent review",
  },
] as const;

export function ModelAdvisorPane(props: {
  selectedProvider?: string | null;
  selectedModelId?: string | null;
  onApplyModel: (model: PickedModelOption, suggestedEffort: string | null) => void;
}) {
  const locale = () => getLocale();
  const initialPrompt = () =>
    locale() === "en-US" ? SCENARIO_PRESETS[3].enPrompt : SCENARIO_PRESETS[3].zhPrompt;
  const taskDraft = signal(initialPrompt());
  const activeChip = signal<string>("multi");
  const strategy = signal<AdvisorStrategy>("balanced");
  const explainOpen = signal(true);
  const syncingFav = signal(false);

  const candidates = computed<Array<CandidateModelInput & { picked: PickedModelOption }>>(() => {
    const machines = bootstrapData()?.machines ?? [];
    const out: Array<CandidateModelInput & { picked: PickedModelOption }> = [];
    const seen = new Set<string>();
    for (const g of pickableModelGroups()) {
      for (const m of g.models) {
        const key = `${m.provider}:${m.modelId}`;
        if (seen.has(key) || m.runnable === false) continue;
        seen.add(key);
        const picked: PickedModelOption = {
          provider: m.provider,
          modelId: m.modelId,
          label: m.label,
          free: m.free,
          available: m.runnable !== false,
          thinkingLevels: m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
        };
        out.push({
          provider: m.provider,
          modelId: m.modelId,
          label: m.label,
          available: m.runnable !== false,
          quotaHealth: modelQuotaHealth(m.provider, m.modelId, machines, null),
          thinkingLevels: m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
          picked,
        });
      }
    }
    return out;
  });

  const recommendation = computed(() =>
    recommendForTask(taskDraft(), candidates(), {
      strategy: strategy(),
      locale: locale(),
    }),
  );

  const pickedByRef = (provider: string, modelId: string): PickedModelOption | null =>
    candidates().find((item) => item.provider === provider && item.modelId === modelId)?.picked ?? null;

  const isSelected = (provider: string, modelId: string) =>
    props.selectedProvider === provider && props.selectedModelId === modelId;

  const strategyOptions = computed(() => [
    { id: "quality", label: t("modelPicker.advisorStrategyQuality"), testID: "advisor-strategy-quality" },
    { id: "balanced", label: t("modelPicker.advisorStrategyBalanced"), testID: "advisor-strategy-balanced" },
    { id: "budget", label: t("modelPicker.advisorStrategyBudget"), testID: "advisor-strategy-budget" },
  ]);

  const applyChoice = (provider: string, modelId: string, suggestedEffort: string | null) => {
    const opt = pickedByRef(provider, modelId);
    if (!opt) return;
    const effort = suggestedEffort ?? defaultEffortFor(opt.thinkingLevels, opt.thinkingDefault);
    props.onApplyModel(opt, effort);
    showToast(t("modelPicker.advisorApplied", { label: opt.label }));
  };

  const syncRolesToFavorites = async () => {
    const rec = recommendation();
    if (syncingFav() || rec.roles.length === 0) return;
    syncingFav.set(true);
    try {
      const existing = bootstrapData()?.topModels?.models ?? [];
      const manualByKey = new Map(
        existing
          .filter((item) => item.roleNoteSource === "manual" && (item.roleNote ?? "").trim() !== "")
          .map((item) => [`${item.provider ?? ""}:${item.modelId ?? ""}`, item]),
      );
      const nextEntries = [];
      const seen = new Set<string>();
      for (const role of rec.roles) {
        const key = `${role.candidate.provider}:${role.candidate.modelId}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const kept = manualByKey.get(key);
        nextEntries.push({
          provider: role.candidate.provider,
          modelId: role.candidate.modelId,
          thinkingLevel: kept?.thinkingLevel ?? role.recommendedEffort ?? null,
          ...(kept?.serviceTier != null ? { serviceTier: kept.serviceTier } : {}),
          roleNote: kept?.roleNote ?? `${role.roleTitle}：${role.roleSubtitle}`,
          roleNoteSource: kept ? ("manual" as const) : ("auto" as const),
        });
      }
      const res = await applyFavoriteModelsPresetResult(nextEntries);
      if (res.ok) {
        showToast(t("modelPicker.advisorSyncedFav", { count: nextEntries.length }));
      }
    } finally {
      syncingFav.set(false);
    }
  };

  const avoidedNames = () =>
    recommendation()
      .avoided.map((item) => item.candidate.label ?? item.candidate.modelId)
      .join("、");

  return (
    <View testID="model-advisor-pane" class="gap-2 px-1 pb-2">
      <Input
        testID="advisor-task-input"
        value={taskDraft()}
        placeholder={t("modelPicker.advisorPlaceholder")}
        onChange={(e) => {
          activeChip.set("");
          taskDraft.set(e.value);
        }}
        class={`${SHEET_INPUT} w-full`}
      />

      <View class="flex-row flex-wrap gap-1">
        <Each of={SCENARIO_PRESETS} key={(s) => s.id}>
          {(sc) => (
            <Button
              testID={`advisor-chip-${sc().id}`}
              onPressDown={() => {
                activeChip.set(sc().id);
                taskDraft.set(locale() === "en-US" ? sc().enPrompt : sc().zhPrompt);
              }}
              style={{ borderCurve: "continuous" }}
              class={`h-[22px] rounded-full px-2 items-center justify-center ${
                activeChip() === sc().id ? "bg-primary" : "bg-foreground/[0.06] hover:bg-foreground/[0.1]"
              }`}
            >
              <Text
                class={`text-[11px] font-medium ${activeChip() === sc().id ? "text-primary-foreground" : "text-foreground"}`}
                style={{ numberOfLines: 1 }}
              >
                {t(sc().labelKey)}
              </Text>
            </Button>
          )}
        </Each>
      </View>

      <SegmentedControl
        value={strategy()}
        options={strategyOptions()}
        testIDPrefix="advisor-strategy"
        size="sm"
        shape="pill"
        fullWidth
        onChange={(id) => {
          if (id === "quality" || id === "balanced" || id === "budget") strategy.set(id);
        }}
      />

      <If when={candidates().length === 0}>
        <Text class="px-2 py-6 text-center text-[12px] text-muted-foreground">
          {t("modelPicker.advisorEmpty")}
        </Text>
      </If>

      <If when={candidates().length > 0}>
        <View
          testID="advisor-verdict-card"
          style={{ borderCurve: "continuous" }}
          class={`rounded-[10px] px-2.5 py-2 gap-0.5 ${
            recommendation().mode === "multi" ? "bg-accent-soft" : "bg-foreground/[0.045]"
          }`}
        >
          <View class="flex-row items-center gap-1.5">
            <Icon
              name={recommendation().mode === "multi" ? "layers" : "check-circle"}
              size={13}
              tone={recommendation().mode === "multi" ? "accent" : "running"}
            />
            <Text class="min-w-0 flex-1 text-[12px] font-medium text-foreground">
              {recommendation().verdictTitle}
            </Text>
          </View>
          <Text class="text-[11px] leading-[15px] text-muted-foreground">
            {recommendation().verdictReason}
          </Text>
        </View>

        <If when={recommendation().mode === "single" && recommendation().primary}>
          {(primary) => (
            <View class="gap-1.5">
              <View
                testID="advisor-primary-card"
                style={{ borderCurve: "continuous" }}
                class="rounded-[10px] border-[0.5px] border-hairline bg-background px-2.5 py-2 gap-1.5"
              >
                <View class="flex-row items-center gap-2">
                  <ModelMark
                    provider={primary().candidate.provider}
                    modelId={primary().candidate.modelId}
                    size={16}
                  />
                  <Text
                    class="min-w-0 flex-1 text-[13px] font-medium text-foreground"
                    style={{ numberOfLines: 1 }}
                  >
                    {primary().candidate.label ?? primary().candidate.modelId}
                  </Text>
                  <Tag label={t("modelPicker.advisorMatch", { pct: primary().matchPercent })} />
                </View>
                <Text class="text-[11px] leading-[15px] text-muted-foreground">
                  {primary().profile.tagline}
                </Text>
                <View class="flex-row items-center justify-between gap-2 pt-0.5">
                  <Text class="text-[11px] text-muted-foreground">
                    {primary().recommendedEffort
                      ? t("modelPicker.advisorEffort", { level: effortDisplayLabel(primary().recommendedEffort) })
                      : t("modelPicker.effortFixed")}
                  </Text>
                  <MacButton
                    testID="advisor-apply-primary"
                    variant={isSelected(primary().candidate.provider, primary().candidate.modelId) ? "default" : "primary"}
                    label={
                      isSelected(primary().candidate.provider, primary().candidate.modelId)
                        ? t("modelPicker.advisorInUse")
                        : t("modelPicker.advisorApply")
                    }
                    onPress={() =>
                      applyChoice(
                        primary().candidate.provider,
                        primary().candidate.modelId,
                        primary().recommendedEffort,
                      )
                    }
                  />
                </View>
              </View>

              <If when={recommendation().alternatives.length > 0}>
                <View class="gap-1">
                  <Text class="px-1 text-[11px] text-muted-foreground">
                    {t("modelPicker.advisorAlternatives")}
                  </Text>
                  <Each of={recommendation().alternatives} key={(item) => `${item.candidate.provider}:${item.candidate.modelId}`}>
                    {(alt) => (
                      <View
                        style={{ borderCurve: "continuous" }}
                        class="flex-row items-center gap-2 rounded-[8px] bg-foreground/[0.035] px-2 py-1.5"
                      >
                        <ModelMark
                          provider={alt().candidate.provider}
                          modelId={alt().candidate.modelId}
                          size={14}
                        />
                        <View class="min-w-0 flex-1">
                          <Text class="text-[12px] text-foreground" style={{ numberOfLines: 1 }}>
                            {alt().candidate.label ?? alt().candidate.modelId}
                          </Text>
                          <Text class="text-[10.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {t("modelPicker.advisorMatch", { pct: alt().matchPercent })} · {alt().profile.shortTag}
                          </Text>
                        </View>
                        <MacButton
                          testID={`advisor-alt-${alt().candidate.modelId}`}
                          label={t("modelPicker.advisorUseAlt")}
                          onPress={() =>
                            applyChoice(
                              alt().candidate.provider,
                              alt().candidate.modelId,
                              alt().recommendedEffort,
                            )
                          }
                        />
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </View>
          )}
        </If>

        <If when={recommendation().mode === "multi" && recommendation().roles.length > 0}>
          <View testID="advisor-multi-roles" class="gap-1.5">
            <View class="gap-1">
              <Each of={recommendation().roles} key={(r) => r.roleKey}>
                {(role) => (
                  <View
                    testID={`advisor-role-${role().roleKey}`}
                    style={{ borderCurve: "continuous" }}
                    class="rounded-[8px] border-[0.5px] border-hairline bg-background px-2 py-1.5 gap-0.5"
                  >
                    <View class="flex-row items-center gap-1.5">
                      <Tag label={role().roleTitle} />
                      <ModelMark
                        provider={role().candidate.provider}
                        modelId={role().candidate.modelId}
                        size={13}
                      />
                      <Text class="min-w-0 flex-1 text-[12px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                        {role().candidate.label ?? role().candidate.modelId}
                      </Text>
                    </View>
                    <Text class="text-[10.5px] leading-[14px] text-muted-foreground">
                      {role().reason}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
            <View class="flex-row items-center justify-end gap-1.5 pt-0.5">
              <MacButton
                testID="advisor-sync-favorites"
                label={t("modelPicker.advisorSyncFav")}
                busy={syncingFav()}
                onPress={() => void syncRolesToFavorites()}
              />
              <MacButton
                testID="advisor-apply-planner"
                variant="primary"
                label={t("modelPicker.advisorApplyPlanner")}
                onPress={() => {
                  const planner = recommendation().roles[0];
                  if (planner) {
                    applyChoice(
                      planner.candidate.provider,
                      planner.candidate.modelId,
                      planner.recommendedEffort,
                    );
                  }
                }}
              />
            </View>
          </View>
        </If>

        <View
          style={{ borderCurve: "continuous" }}
          class="rounded-[9px] bg-foreground/[0.035] overflow-hidden"
        >
          <Button
            testID="advisor-explain-toggle"
            onPressDown={() => explainOpen.set(!explainOpen())}
            class={`h-7 flex-row items-center justify-between px-2.5 ${FILL.idle}`}
          >
            <Text class="text-[11px] font-medium text-muted-foreground">
              {explainOpen() ? t("modelPicker.advisorExplainHide") : t("modelPicker.advisorExplainShow")}
            </Text>
            <Icon name={explainOpen() ? "chevron-up" : "chevron-down"} size={12} tone="muted" />
          </Button>
          <If when={explainOpen()}>
            <View testID="advisor-explain-body" class="gap-1 px-2.5 pb-2">
              <If when={recommendation().avoided.length > 0}>
                <View
                  testID="advisor-avoided-notice"
                  style={{ borderCurve: "continuous" }}
                  class="rounded-[6px] bg-status-waiting-soft px-2 py-1"
                >
                  <Text class="text-[11px] leading-[15px] text-status-waiting">
                    {t("modelPicker.advisorAvoided", { names: avoidedNames() })}
                  </Text>
                </View>
              </If>
              <If when={recommendation().runnerUpReason}>
                {(why) => (
                  <Text class="text-[11px] leading-[15px] text-muted-foreground">{why()}</Text>
                )}
              </If>
              <Text class="text-[11px] leading-[15px] text-muted-foreground">
                {recommendation().cacheHint}
              </Text>
            </View>
          </If>
        </View>
      </If>
    </View>
  );
}
