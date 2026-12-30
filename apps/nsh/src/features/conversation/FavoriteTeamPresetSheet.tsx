import { computed, signal, Text, View } from "nsh";
import {
  buildFavoriteTeamPreset,
  type CandidateModelInput,
  type ExistingFavoriteInput,
  type TeamPresetGoal,
} from "../../../../../packages/shared/src/models/model-profiles";
import { getLocale, t } from "../../i18n";
import { modelQuotaHealth } from "../../lib/model-quota";
import type { TopModelEntry } from "../../lib/model-settings";
import {
  applyFavoriteModelsPresetResult,
  bootstrapData,
  catalogLabel,
  pickableModelGroups,
  showToast,
} from "../../store/app-store";
import { Icon, ModelMark } from "../../ui/icons";
import { SegmentedControl } from "../../ui/option-row";
import { Tag } from "../../ui/primitives";
import { FormSheet, SheetCard } from "../../ui/settings-parts";

export function FavoriteTeamPresetSheet(props: {
  open: boolean;
  onClose: () => void;
  onApplied: (previous: TopModelEntry[]) => void;
}) {
  const goal = signal<TeamPresetGoal>("balanced");
  const busy = signal(false);

  const existingFavorites = computed<ExistingFavoriteInput[]>(() =>
    (bootstrapData()?.topModels?.models ?? []).flatMap((item) => {
      const provider = (item.provider ?? item.providerId ?? item.vendor ?? "").trim();
      const modelId = (item.modelId ?? item.id ?? item.name ?? "").trim();
      if (!provider || !modelId) return [];
      return [
        {
          provider,
          modelId,
          thinkingLevel: item.thinkingLevel ?? null,
          ...(item.serviceTier != null ? { serviceTier: item.serviceTier } : {}),
          roleNote: item.roleNote ?? null,
          ...(item.roleNoteSource ? { roleNoteSource: item.roleNoteSource } : {}),
        },
      ];
    }),
  );

  const candidates = computed<CandidateModelInput[]>(() => {
    const machines = bootstrapData()?.machines ?? [];
    const out: CandidateModelInput[] = [];
    const seen = new Set<string>();
    for (const g of pickableModelGroups()) {
      for (const m of g.models) {
        const key = `${m.provider}:${m.modelId}`;
        if (seen.has(key) || m.runnable === false) continue;
        seen.add(key);
        out.push({
          provider: m.provider,
          modelId: m.modelId,
          label: m.label,
          available: m.runnable !== false,
          quotaHealth: modelQuotaHealth(m.provider, m.modelId, machines, null),
          thinkingLevels: m.thinkingLevels,
          thinkingDefault: m.thinkingDefault,
        });
      }
    }
    return out;
  });

  const preset = computed(() =>
    buildFavoriteTeamPreset(candidates(), existingFavorites(), {
      goal: goal(),
      locale: getLocale(),
    }),
  );

  const goalOptions = computed(() => [
    { id: "balanced", label: t("models.autoPairGoalBalanced"), testID: "team-goal-balanced" },
    { id: "saver", label: t("models.autoPairGoalSaver"), testID: "team-goal-saver" },
    { id: "frontend", label: t("models.autoPairGoalFrontend"), testID: "team-goal-frontend" },
  ]);

  const previousLabelAt = (idx: number): string => {
    const prev = existingFavorites()[idx];
    if (!prev) return t("models.autoPairBeforeEmpty");
    return t("models.autoPairBefore", { name: catalogLabel(prev.provider, prev.modelId) });
  };

  const avoidedNames = () =>
    preset()
      .avoided.map((item) => item.label ?? item.modelId)
      .join("、");

  const apply = async () => {
    if (busy() || preset().items.length === 0) return;
    busy.set(true);
    try {
      const previous: TopModelEntry[] = existingFavorites().map((item) => ({
        provider: item.provider,
        modelId: item.modelId,
        thinkingLevel: item.thinkingLevel ?? null,
        ...(item.serviceTier != null ? { serviceTier: item.serviceTier } : {}),
        ...(item.roleNote != null ? { roleNote: item.roleNote } : {}),
        ...(item.roleNoteSource ? { roleNoteSource: item.roleNoteSource } : {}),
      }));
      const next: TopModelEntry[] = preset().items.map((item) => ({
        provider: item.provider,
        modelId: item.modelId,
        thinkingLevel: item.thinkingLevel,
        ...(item.serviceTier != null ? { serviceTier: item.serviceTier } : {}),
        roleNote: item.roleNote,
        roleNoteSource: item.roleNoteSource,
      }));
      const res = await applyFavoriteModelsPresetResult(next);
      if (res.ok) {
        props.onApplied(previous);
        props.onClose();
        showToast(t("models.autoPairApplied"));
      }
    } finally {
      busy.set(false);
    }
  };

  return (
    <FormSheet
      testID="favorite-team-preset-sheet"
      open={props.open}
      width={520}
      icon={<Icon name="sparkles" size={18} tone="fg" />}
      title={t("models.autoPairTitle")}
      confirm={t("models.autoPairApply")}
      enterMode="submit"
      busy={busy()}
      disabled={preset().items.length === 0}
      onConfirm={() => void apply()}
      onClose={props.onClose}
    >
      <View class="gap-3">
        <Text class="text-[12px] leading-[17px] text-muted-foreground">
          {t("models.autoPairHint")}
        </Text>

        <SegmentedControl
          value={goal()}
          options={goalOptions()}
          testIDPrefix="team-goal"
          size="md"
          shape="rounded"
          fullWidth
          onChange={(id) => {
            if (id === "balanced" || id === "saver" || id === "frontend") goal.set(id);
          }}
        />

        <If when={preset().avoided.length > 0}>
          <View
            testID="team-preset-avoided-notice"
            style={{ borderCurve: "continuous" }}
            class="rounded-[10px] bg-status-waiting-soft px-3 py-2"
          >
            <Text class="text-[12px] text-status-waiting">
              {t("models.autoPairAvoidNotice", { names: avoidedNames() })}
            </Text>
          </View>
        </If>

        <If when={preset().preservedManualCount > 0}>
          <View
            testID="team-preset-manual-notice"
            style={{ borderCurve: "continuous" }}
            class="rounded-[10px] bg-accent-soft px-3 py-2"
          >
            <Text class="text-[12px] text-accent">
              {t("models.autoPairManualNotice", { count: preset().preservedManualCount })}
            </Text>
          </View>
        </If>

        <SheetCard>
          <Each of={preset().items} key={(item) => `${item.provider}:${item.modelId}`}>
            {(item, index) => (
              <View
                testID={`team-preset-row-${index() + 1}`}
                class="flex-row items-start gap-3 border-b-[0.5px] border-hairline py-2.5 last:border-b-0"
              >
                <Text
                  class="w-5 shrink-0 pt-0.5 font-mono text-[11px] text-muted-foreground"
                  style={{ fontVariant: ["tabular-nums"] }}
                >
                  #{index() + 1}
                </Text>
                <View class="pt-0.5">
                  <ModelMark provider={item().provider} modelId={item().modelId} size={16} />
                </View>
                <View class="min-w-0 flex-1 gap-0.5">
                  <View class="flex-row flex-wrap items-center gap-1.5">
                    <Text class="text-[13px] font-medium text-foreground">{item().label}</Text>
                    <Tag label={item().slotLabel} />
                    <If when={item().preservedManual}>
                      <Tag testID={`team-preset-manual-${item().modelId}`} label={t("models.autoPairManualKept")} />
                    </If>
                  </View>
                  <Text class="text-[12px] leading-[16px] text-muted-foreground">
                    {item().roleNote}
                  </Text>
                  <Text class="text-[11px] text-muted-foreground/80">
                    {previousLabelAt(index())}
                  </Text>
                </View>
              </View>
            )}
          </Each>
        </SheetCard>
      </View>
    </FormSheet>
  );
}
