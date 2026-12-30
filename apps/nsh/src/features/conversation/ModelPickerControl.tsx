import { isPhone } from "../../lib/phone";
import { computed, effect, type JSX, signal, Text, untracked, View } from "nsh";
import { modelQuotaBadgeText } from "../../lib/model-quota";
import type { OptionDetail as Described } from "../../api/types";
import { resolveModelProfile } from "../../../../../packages/shared/src/models/model-profiles";
import { getLocale, t } from "../../i18n";
import { defaultEffortFor, effortDisplayLabel } from "../../lib/format";
import { isModelUnavailable, pickFallbackAvailableModel } from "../../lib/model-settings";
import {
  bootstrapData,
  connectionState,
  fastTierOf,
  favoriteModelRows,
  localRunnerState,
  modelCatalog,
  modelMetaOf,
  openSettings,
  pickableModelGroups,
} from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { EntityHover } from "../../ui/entity-hover";
import { Icon, ModelMark, SourceMark } from "../../ui/icons";
import { LoadingLine, Skeleton, SkeletonRows } from "../../ui/loading";
import { modelMentionId } from "../../ui/mention-icon";
import { SHORTCUTS } from "../../lib/shortcuts";
import { NativeTooltip } from "../../ui/native-tooltip";
import { OptionDetail, OptionHeading, OptionRow, SegmentButton, SegmentedControl } from "../../ui/option-row";
import { isFreeModel, stripFreeModelLabel } from "../../../../../packages/shared/src/models/model-display";
import { MacButton, NativePopover, NativePressButton, Tag } from "../../ui/primitives";
import { SearchField } from "../../ui/search-field";
import { OPTION_ROW } from "../../ui/surface-tokens";
import { FavoriteStar } from "./FavoriteStar";
import { ModelAdvisorPane } from "./ModelAdvisorPane";

export { effortDisplayLabel };

const MODEL_LABEL_MAX_PX = 180;

function ModelRow(props: {
  testID: string;
  provider: string;
  modelId: string;
  label: string;
  free?: boolean;
  available?: boolean;
  roleNote?: string | null;
  quotaText?: string | null;
  checked: boolean;
  onPress: () => void;
  onStar: () => void;
}) {
  const isFree = () => props.free === true || isFreeModel(props.modelId, props.label);
  const displayLabel = () => (isFree() ? stripFreeModelLabel(props.label) : props.label);
  const unavailable = () => props.available === false;
  return (
    <View class="group relative">
      <View class={unavailable() ? "opacity-55" : ""}>
        <EntityHover entity={{ kind: "model", id: modelMentionId(props), label: props.label }} placement="right">
          <OptionRow
            testID={props.testID}
            icon={<ModelMark provider={props.provider} modelId={props.modelId} size={OPTION_ROW.iconPx} />}
            label={displayLabel()}
            detail={!unavailable() ? (props.roleNote ?? undefined) : undefined}
            selected={props.checked}
            onPress={unavailable() ? undefined : props.onPress}
            trailing={
              <View class="shrink-0 flex-row items-center gap-1.5 pr-7">
                <If when={unavailable()}>
                  <Tag testID={`model-unavailable-badge-${props.modelId}`} label={t("models.unavailable")} />
                </If>
                <If when={!unavailable() && Boolean(props.quotaText)}>
                  <Text
                    testID={`model-quota-badge-${props.modelId}`}
                    class="shrink-0 font-mono text-[11px] text-muted-foreground"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {props.quotaText}
                  </Text>
                </If>
                <If when={!unavailable() && isFree()}>
                  <Tag testID={`model-free-badge-${props.modelId}`} label="Free" />
                </If>
                <If when={!unavailable() && props.checked}>
                  <Icon name="check" size={16} tone="fg" />
                </If>
              </View>
            }
          />
        </EntityHover>
      </View>
      <View class="absolute right-1.5 top-1.5">
        <FavoriteStar testID={`model-star-${props.modelId}`} model={props} onToggle={props.onStar} />
      </View>
    </View>
  );
}

function EffortRail(props: {
  levels: readonly string[];
  active: string | null;
  loading?: boolean;
  byDefault?: string;
  details?: readonly Described[];
  fast?: Described | null;
  tier?: string | null;
  onTier?: (tier: string | null) => void;
  onSelect: (level: string | null) => void;
}) {
  let lastWheelAt = 0;
  const stops = () => props.levels;
  const activeStop = () => (props.active && props.levels.includes(props.active) ? props.active : (props.byDefault ?? ""));
  const segmentOptions = computed(() =>
    props.levels.map((stop) => ({
      id: stop,
      label: effortDisplayLabel(stop),
      testID: `effort-option-${stop}`,
      about: props.details?.find((one) => one.id === stop)?.description,
    })),
  );

  const selectStop = (stop: string) => {
    if (stop !== props.active) props.onSelect(stop);
  };

  const stepBy = (delta: number) => {
    const list = stops();
    const cur = Math.max(0, list.indexOf(activeStop()));
    const nextIdx = Math.max(0, Math.min(list.length - 1, cur + delta));
    const nextStop = list[nextIdx];
    if (nextStop) selectStop(nextStop);
  };

  return (
    <View
      testID="effort-rail"
      onWheel={(e) => {
        const now = Date.now();
        if (now - lastWheelAt < 120) return;
        const delta = Math.abs(e.delta.y) >= Math.abs(e.delta.x) ? -e.delta.y : e.delta.x;
        if (Math.abs(delta) < 1) return;
        lastWheelAt = now;
        stepBy(delta > 0 ? 1 : -1);
      }}
      class="h-10 border-t-[0.5px] border-foreground/[0.08] pl-4 pr-3 flex-row items-center justify-between gap-2.5"
    >
      <Text class="text-[12px] text-muted-foreground shrink-0">{t("modelPicker.reasoning")}</Text>
      <View class="flex-row items-center gap-1">
        <If when={stops().length === 0 && props.loading}>
          <View testID="effort-loading" class="px-2 flex-row items-center">
            <Skeleton width={68} height={12} />
          </View>
        </If>
        <If when={stops().length === 0 && !props.loading}>
          <Text testID="effort-fixed" class="px-2 text-[12px] text-muted-foreground">
            {t("modelPicker.effortFixed")}
          </Text>
        </If>
        <If when={stops().length > 0}>
          <SegmentedControl
            value={activeStop()}
            options={segmentOptions()}
            testIDPrefix="effort-option"
            size="sm"
            shape="pill"
            onChange={selectStop}
          />
        </If>
        <If when={props.onTier && props.fast}>
          {(fast) => (
            <NativeTooltip text={fast().description ?? t("modelPicker.fastTooltip")}>
              <SegmentButton
                testID="model-picker-fast-toggle"
                label="Fast"
                icon="zap"
                selected={props.tier === fast().id}
                onPressDown={() => props.onTier?.(props.tier === fast().id ? null : fast().id)}
              />
            </NativeTooltip>
          )}
        </If>
      </View>
    </View>
  );
}

const MODEL_PICKER = {
  width: 520,
  providerWidth: isPhone ? 148 : 190,
  minRows: 7,
  maxRows: 10,
  footerHeight: 80,
} as const;

export interface PickedModelOption {
  provider: string;
  modelId: string;
  label: string;
  free?: boolean;
  available?: boolean;
  roleNote?: string | null;
  thinkingLevels?: readonly string[];
  thinkingDefault?: string;
}

export interface PickerNotice {
  text: string;
  label: string;
  onPress: () => void;
}

export function ModelPickerControl(props: {
  notice?: PickerNotice | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedProvider?: string | null;
  selectedModelId?: string | null;
  selectedLabel: string;
  unset?: boolean;
  selectedEffort: string | null;
  thinkingLevels?: readonly string[];
  thinkingDefault?: string;
  placement?: "top" | "bottom";
  align?: "start" | "end";
  zoom?: number;
  offset?: number;
  popoverTestID?: string;
  triggerTestID?: string;
  showQuota?: boolean;
  tooltipDisabled?: boolean;
  emptyLabel?: string;
  onSetupModel?: () => void;
  onChooseModel: (model: PickedModelOption) => void;
  onChooseEffort: (level: string | null) => void;
  selectedTier?: string | null;
  onChooseTier?: (tier: string | null) => void;
  iconOnly?: boolean;
  renderTrigger?: (args: {
    measure: JSX.Element;
    toggle: () => void;
    warmAnchor: () => void;
    open: boolean;
  }) => JSX.Element;
}) {
  const query = signal("");
  const activeKey = signal<string>("__favorites__");
  const groups = () => pickableModelGroups();
  const chosen = () => ({ provider: props.selectedProvider, modelId: props.selectedModelId });
  const fast = () => (props.onChooseTier ? fastTierOf(chosen()) : null);
  const details = () =>
    props.selectedProvider && props.selectedModelId
      ? modelMetaOf({ provider: props.selectedProvider, modelId: props.selectedModelId })?.thinkingDetails
      : undefined;
  const loadingModels = () =>
    !searching() &&
    groups().length === 0 &&
    (connectionState() === "loading" || !bootstrapData() || localRunnerState() === "starting");
  const needsModelSetup = () =>
    groups().length === 0 &&
    !(props.selectedProvider && props.selectedModelId) &&
    Boolean(bootstrapData()) &&
    localRunnerState() !== "starting";
  const emptyText = () => props.emptyLabel ?? t("modelPicker.emptyDefault");
  const openSetup = () => {
    if (props.onSetupModel) props.onSetupModel();
    else openSettings("models", { addProvider: true });
  };
  effect(() => {
    if (props.open && needsModelSetup()) {
      queueMicrotask(() => {
        props.onOpenChange(false);
        openSetup();
      });
    }
  });

  const isCurrent = (provider: string, modelId: string, label: string) => {
    if (props.selectedProvider && props.selectedModelId) {
      return props.selectedProvider === provider && props.selectedModelId === modelId;
    }
    return props.selectedLabel === label;
  };

  const choose = (m: PickedModelOption) => {
    if (m.available === false) return;
    props.onOpenChange(false);
    query.set("");
    props.onChooseModel(m);
  };

  const kept = signal<PickedModelOption[] | null>(null);
  const showTab = (key: string) => {
    query.set("");
    kept.set(null);
    activeKey.set(key);
  };
  const keepRows = () => {
    if (untracked(kept) === null && untracked(resolvedKey) === "__favorites__") kept.set(untracked(favorites));
  };

  const favorites = (): PickedModelOption[] =>
    favoriteModelRows().map((m) => ({
      provider: m.provider,
      modelId: m.modelId,
      label: m.label,
      free: m.free,
      available: m.available,
      roleNote: m.roleNote,
      thinkingLevels: m.thinkingLevels,
      thinkingDefault: m.thinkingDefault,
    }));

  const offersFavorites = () => favorites().length > 0 || kept() !== null;
  const offersAdvisor = () => groups().length > 0;

  const unavailableFallback = () => {
    const selected =
      props.selectedProvider && props.selectedModelId
        ? { provider: props.selectedProvider, modelId: props.selectedModelId }
        : null;
    if (!selected || !isModelUnavailable(selected, modelCatalog())) return null;
    return pickFallbackAvailableModel(modelCatalog(), selected);
  };

  const resolvedKey = () => {
    const cur = activeKey();
    if (cur === "__advisor__" && offersAdvisor()) return cur;
    if (cur === "__favorites__" && offersFavorites()) return cur;
    if (groups().some((g) => g.key === cur)) return cur;
    if (favorites().length > 0) return "__favorites__";
    return groups()[0]?.key ?? "";
  };

  const currentGroup = () => groups().find((g) => g.key === resolvedKey()) ?? null;

  const rightModels = (): PickedModelOption[] => {
    const q = query().trim().toLowerCase();
    if (q) {
      return groups().flatMap((g) =>
        g.models.filter((m) => `${m.label} ${m.modelId} ${g.label}`.toLowerCase().includes(q)),
      );
    }
    if (resolvedKey() === "__favorites__") return kept() ?? favorites();
    return currentGroup()?.models ?? [];
  };

  const searching = () => query().trim().length > 0;
  const listHeight = () => {
    const rows = groups().length + (offersFavorites() ? 1 : 0) + (offersAdvisor() ? 1 : 0);
    const shown = Math.max(MODEL_PICKER.minRows, Math.min(MODEL_PICKER.maxRows, rows));
    return shown * OPTION_ROW.heightPx + 16;
  };
  const bannerHeight = () => (unavailableFallback() ? 40 : 0) + (props.notice ? 40 : 0);

  const rightTitle = () => {
    if (query().trim().length > 0) return t("modelPicker.searchResults");
    if (resolvedKey() === "__advisor__") return t("modelPicker.advisorHeading");
    if (resolvedKey() === "__favorites__") return t("modelPicker.favorites");
    return currentGroup()?.label ?? t("modelPicker.modelsFallback");
  };

  const levels = () => props.thinkingLevels ?? [];
  const offersEffort = () => levels().length > 0;
  const resolvedDefault = () => defaultEffortFor(levels(), props.thinkingDefault);
  const effort = () => {
    const lv = levels();
    if (lv.length === 0) return null;
    return props.selectedEffort && lv.includes(props.selectedEffort) ? props.selectedEffort : resolvedDefault();
  };

  return (
    <>
      <If when={needsModelSetup()}>
        <NativeTooltip
          text={t("modelPicker.connectTooltip")}
          disabled={props.tooltipDisabled}
          testID="tooltip-model-picker"
          class={props.iconOnly ? "shrink-0" : "min-w-0 shrink flex-row"}
        >
          <NativePressButton
            testID={props.triggerTestID ?? "model-picker-trigger"}
            accessibilityLabel={emptyText()}
            onPress={openSetup}
            class={
              props.iconOnly
                ? "h-8 w-8 shrink-0 rounded-full items-center justify-center"
                : "h-[30px] min-w-0 shrink rounded-full px-2.5 flex-row items-center gap-1.5"
            }
          >
            <Icon name="plus" size={props.iconOnly ? 16 : 12} tone="muted" />
            <If when={!props.iconOnly}>
              <Text class="min-w-0 shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {emptyText()}
              </Text>
            </If>
          </NativePressButton>
        </NativeTooltip>
      </If>
      <If when={!needsModelSetup()}>
        <NativePopover
          testID={props.popoverTestID ?? "model-picker-browser"}
          zoom={props.zoom ?? 1}
          open={props.open}
          onOpenChange={(open) => {
            props.onOpenChange(open);
            kept.set(null);
            if (!open) query.set("");
            else if (props.selectedProvider && groups().some((g) => g.key === props.selectedProvider)) {
              activeKey.set(props.selectedProvider);
            }
          }}
          width={MODEL_PICKER.width}
          estimatedHeight={listHeight() + MODEL_PICKER.footerHeight + bannerHeight()}
          fixedHeight={listHeight() + MODEL_PICKER.footerHeight + bannerHeight()}
          placement={props.placement ?? "top"}
          align={props.align ?? "end"}
          offset={props.offset ?? 14}
          trigger={({ measure, toggle, warmAnchor }) =>
            props.renderTrigger ? (
              props.renderTrigger({ measure, toggle, warmAnchor, open: props.open })
            ) : (
            <NativeTooltip
              text={t("modelPicker.triggerTooltip")}
              keys={SHORTCUTS.switchModel.keys}
              disabled={props.tooltipDisabled ?? props.open}
              testID="tooltip-model-picker"
              class={props.iconOnly ? "shrink-0" : "min-w-0 shrink flex-row"}
            >
              <NativePressButton
                testID={props.triggerTestID ?? "model-picker-trigger"}
                active={props.open}
                onHover={warmAnchor}
                onPressDown={toggle}
                accessibilityLabel={[
                  t("modelPicker.switchLabel"),
                  props.selectedLabel,
                  !props.unset && offersEffort() && effort() ? effortDisplayLabel(effort()) : "",
                ]
                  .filter(Boolean)
                  .join(t("core.commaSep"))}
                class={
                  props.iconOnly
                    ? "h-8 w-8 shrink-0 rounded-full items-center justify-center"
                    : "h-[30px] min-w-0 shrink rounded-full px-2.5 flex-row items-center gap-1.5"
                }
              >
                {measure}
                <ModelMark
                  provider={props.selectedProvider}
                  modelId={props.selectedModelId ?? props.selectedLabel}
                  size={props.iconOnly ? 17 : 15}
                  ink="fg"
                />
                <If when={!props.iconOnly}>
                  <Text
                    class="min-w-0 shrink text-[13px] font-medium text-foreground"
                    style={{ numberOfLines: 1, maxWidth: MODEL_LABEL_MAX_PX }}
                  >
                    {props.selectedLabel}
                  </Text>
                  <If when={!props.unset && offersEffort() && Boolean(effort())}>
                    <Text class="shrink-0 text-[13px] text-muted-foreground">{effortDisplayLabel(effort())}</Text>
                  </If>
                  <If when={fast() && props.selectedTier === fast()?.id}>
                    <View testID="model-fast-indicator" accessibilityLabel={t("modelPicker.fastEnabled")} class="shrink-0">
                      <Icon name="zap" size={12} tone="muted" />
                    </View>
                  </If>
                </If>
              </NativePressButton>
            </NativeTooltip>
            )
          }
        >
          <View class="w-full">
            <If when={props.notice}>
              {(notice) => (
                <View testID="model-picker-notice" class="h-10 border-b-[0.5px] border-foreground/[0.08] px-3 flex-row items-center justify-between gap-2">
                  <Text class="min-w-0 flex-1 text-[12px] text-status-waiting" style={{ numberOfLines: 1 }}>
                    {notice().text}
                  </Text>
                  <MacButton
                    testID="model-picker-sign-in"
                    label={notice().label}
                    onPress={() => {
                      props.onOpenChange(false);
                      notice().onPress();
                    }}
                  />
                </View>
              )}
            </If>
            <If when={unavailableFallback()}>
              {(fb) => (
                <View class="h-10 border-b-[0.5px] border-foreground/[0.08] px-3 flex-row items-center justify-between gap-2">
                  <Text class="min-w-0 flex-1 text-[12px] text-status-waiting" style={{ numberOfLines: 1 }}>
                    {t("modelPicker.unavailable")}
                  </Text>
                  <MacButton
                    testID="model-picker-switch-fallback"
                    label={t("modelPicker.switchTo", { label: fb().label })}
                    onPress={() => choose(fb())}
                  />
                </View>
              )}
            </If>
            <View class="flex-row" style={{ height: listHeight() }}>
              <View class="border-r-[0.5px] border-foreground/[0.08] shrink-0" style={{ width: MODEL_PICKER.providerWidth }}>
                <AppScroll fadeEdges class="flex-1" contentClass="p-2">
                  <If when={offersAdvisor()}>
                    <OptionRow
                      testID="provider-tab-advisor"
                      icon={<Icon name="sparkles" size={OPTION_ROW.iconPx} tone="fg" />}
                      label={t("modelPicker.advisorTab")}
                      selected={resolvedKey() === "__advisor__" && !searching()}
                      onPressDown={() => showTab("__advisor__")}
                    />
                  </If>
                  <If when={offersFavorites()}>
                    <OptionRow
                      testID="provider-tab-favorites"
                      icon={<Icon name="star" size={OPTION_ROW.iconPx} tone="fg" />}
                      label={t("modelPicker.favorites")}
                      selected={resolvedKey() === "__favorites__" && !searching()}
                      onPressDown={() => showTab("__favorites__")}
                      trailing={<OptionDetail text={String(favorites().length)} />}
                    />
                  </If>
                  <Each of={groups()} key={(g) => g.key}>
                    {(g) => (
                      <OptionRow
                        testID={`model-provider-${g().key}`}
                        icon={<SourceMark provider={g().key} size={OPTION_ROW.iconPx} />}
                        label={g().label}
                        selected={resolvedKey() === g().key && !searching()}
                        onPressDown={() => showTab(g().key)}
                        trailing={<OptionDetail text={String(g().models.length)} />}
                      />
                    )}
                  </Each>
                </AppScroll>
              </View>
              <AppScroll fadeEdges class="flex-1 min-w-0" contentClass="p-2 pt-1">
                <OptionHeading label={rightTitle()} />
                <If when={resolvedKey() === "__advisor__" && !searching()}>
                  <ModelAdvisorPane
                    selectedProvider={props.selectedProvider}
                    selectedModelId={props.selectedModelId}
                    onApplyModel={(m, suggestedEffort) => {
                      choose(m);
                      if (suggestedEffort !== null) props.onChooseEffort(suggestedEffort);
                    }}
                  />
                </If>
                <If when={resolvedKey() !== "__advisor__" || searching()}>
                <If when={loadingModels()}>
                  <View class="px-2 py-2 gap-1">
                    <LoadingLine testID="model-picker-loading" label={t("asyncCollection.loadingModels")} />
                    <SkeletonRows count={4} icon={false} label={t("asyncCollection.loadingModels")} />
                  </View>
                </If>
                <If when={!loadingModels() && rightModels().length === 0}>
                  <Text class="px-3 py-8 text-center text-[13px] text-muted-foreground">{t("modelPicker.emptyMatch")}</Text>
                </If>
                <Each of={rightModels()} key={(m) => `${resolvedKey()}:${m.provider}:${m.modelId}`}>
                  {(m) => (
                    <ModelRow
                      testID={`model-option-${m().modelId}`}
                      provider={m().provider}
                      modelId={m().modelId}
                      label={m().label}
                      free={m().free}
                      available={m().available}
                      roleNote={
                        resolvedKey() === "__favorites__" && !searching()
                          ? m().roleNote
                          : resolveModelProfile(m().provider, m().modelId, m().label, getLocale()).shortTag
                      }
                      quotaText={
                        props.showQuota
                          ? modelQuotaBadgeText(
                              m().provider,
                              m().modelId,
                              bootstrapData()?.machines ?? [],
                              null,
                            )
                          : null
                      }
                      checked={isCurrent(m().provider, m().modelId, m().label)}
                      onPress={() => choose(m())}
                      onStar={keepRows}
                    />
                  )}
                </Each>
                </If>
              </AppScroll>
            </View>
            <EffortRail
              levels={levels()}
              active={props.selectedEffort ?? null}
              loading={loadingModels()}
              byDefault={resolvedDefault() ?? undefined}
              details={details()}
              fast={fast()}
              tier={props.selectedTier}
              onTier={props.onChooseTier}
              onSelect={props.onChooseEffort}
            />
            <View class="border-t-[0.5px] border-foreground/[0.08]">
              <SearchField
                bare
                testID="model-picker-search"
                autoFocus={!isPhone}
                value={query()}
                onChange={(v) => query.set(v)}
                placeholder={t("modelPicker.searchPlaceholder")}
              />
            </View>
          </View>
        </NativePopover>
      </If>
    </>
  );
}
