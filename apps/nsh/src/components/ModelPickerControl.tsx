import { isPhone } from "../lib/phone";
import { effect, signal, Text, View } from "nsh";
import { t } from "../i18n";
import { isModelUnavailable, pickFallbackAvailableModel } from "../lib/model-settings";
import { modelCatalog, openSettings, pickableModelGroups, recentModels } from "../store/app-store";
import { Icon, ModelMark, SourceMark } from "../ui/icons";
import { NativeTooltip } from "../ui/native-tooltip";
import { OptionDetail, OptionHeading, OptionRow, SegmentButton, SegmentedControl } from "../ui/option-row";
import { MacButton, NativePopover, NativePressButton } from "../ui/primitives";
import { SearchField } from "../ui/search-field";
import { OPTION_ROW } from "../ui/surface-tokens";
import { AppScroll } from "../ui/app-scroll";

const MODEL_LABEL_MAX_PX = 180;
const fastModeEnabled = signal(false);

function supportsFastMode(provider?: string | null, modelId?: string | null): boolean {
  return modelCatalog().some((group) =>
    group.models.some((m) => m.provider === provider && m.modelId === modelId && m.supportsFastMode === true),
  );
}

export function effortDisplayLabel(level?: string | null): string {
  const v = (level ?? "").trim().toLowerCase();
  if (!v || v === "auto") return "Auto";
  if (v === "low") return "Low";
  if (v === "medium") return "Medium";
  if (v === "high") return "High";
  if (v === "max") return "Max";
  return level ?? "Auto";
}

function ModelRow(props: {
  testID: string;
  provider: string;
  modelId: string;
  label: string;
  checked: boolean;
  onPress: () => void;
}) {
  return (
    <OptionRow
      testID={props.testID}
      icon={<ModelMark provider={props.provider} modelId={props.modelId} size={OPTION_ROW.iconPx} />}
      label={props.label}
      selected={props.checked}
      onPress={props.onPress}
      trailing={
        <If when={props.checked}>
          <Icon name="check" size={16} tone="fg" />
        </If>
      }
    />
  );
}

function EffortRail(props: {
  levels: readonly string[];
  active: string | null;
  showFast?: boolean;
  onSelect: (level: string | null) => void;
}) {
  let lastWheelAt = 0;
  const stops = () => ["__auto__", ...props.levels];
  const activeStop = () => props.active ?? "__auto__";

  const selectStop = (stop: string) => {
    const next = stop === "__auto__" ? null : stop;
    if (next !== props.active) props.onSelect(next);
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
        <SegmentedControl
          value={activeStop()}
          options={stops().map((stop) => ({
            id: stop,
            label: stop === "__auto__" ? "Auto" : effortDisplayLabel(stop),
            testID: stop === "__auto__" ? "effort-option-auto" : `effort-option-${stop}`,
          }))}
          testIDPrefix="effort-option"
          size="sm"
          shape="pill"
          onChange={selectStop}
          onDragOver={selectStop}
        />
        <If when={Boolean(props.showFast)}>
          <NativeTooltip text={t("modelPicker.fastTooltip")}>
            <SegmentButton
              testID="model-picker-fast-toggle"
              label="Fast"
              icon="zap"
              selected={fastModeEnabled()}
              onPressDown={() => fastModeEnabled.update((v) => !v)}
            />
          </NativeTooltip>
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
  thinkingDefault?: string;
}

export function ModelPickerControl(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedProvider?: string | null;
  selectedModelId?: string | null;
  selectedLabel: string;
  unset?: boolean;
  selectedEffort: string | null;
  thinkingLevels?: readonly string[];
  placement?: "top" | "bottom";
  align?: "start" | "end";
  zoom?: number;
  offset?: number;
  popoverTestID?: string;
  triggerTestID?: string;
  tooltipDisabled?: boolean;
  emptyLabel?: string;
  onSetupModel?: () => void;
  onChooseModel: (model: PickedModelOption) => void;
  onChooseEffort: (level: string | null) => void;
}) {
  const query = signal("");
  const activeKey = signal<string>("__recent__");
  const groups = () => pickableModelGroups();
  const offersFast = () => supportsFastMode(props.selectedProvider, props.selectedModelId);
  const needsModelSetup = () => groups().length === 0 && !(props.selectedProvider && props.selectedModelId);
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
    props.onOpenChange(false);
    query.set("");
    props.onChooseModel(m);
  };

  const pickableSet = () =>
    new Set(groups().flatMap((g) => g.models.map((m) => `${m.provider}:${m.modelId}`)));

  const favorites = () => {
    const pickable = pickableSet();
    const favGroup = modelCatalog().find((g) => g.key === "favorites");
    return (favGroup?.models ?? []).filter((m) => pickable.has(`${m.provider}:${m.modelId}`));
  };

  const recent = () => {
    const pickable = pickableSet();
    return recentModels().filter((m) => pickable.has(`${m.provider}:${m.modelId}`));
  };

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
    if (cur === "__favorites__" && favorites().length > 0) return cur;
    if (cur === "__recent__" && recent().length > 0) return cur;
    if (groups().some((g) => g.key === cur)) return cur;
    if (recent().length > 0) return "__recent__";
    if (favorites().length > 0) return "__favorites__";
    return groups()[0]?.key ?? "";
  };

  const currentGroup = () => groups().find((g) => g.key === resolvedKey()) ?? null;

  const rightModels = () => {
    const q = query().trim().toLowerCase();
    if (q) {
      return groups().flatMap((g) =>
        g.models.filter((m) => `${m.label} ${m.modelId} ${g.label}`.toLowerCase().includes(q)),
      );
    }
    if (resolvedKey() === "__favorites__") return favorites();
    if (resolvedKey() === "__recent__") return recent();
    return currentGroup()?.models ?? [];
  };

  const searching = () => query().trim().length > 0;
  const listHeight = () => {
    const rows = groups().length + (recent().length > 0 ? 1 : 0) + (favorites().length > 0 ? 1 : 0);
    const shown = Math.max(MODEL_PICKER.minRows, Math.min(MODEL_PICKER.maxRows, rows));
    return shown * OPTION_ROW.heightPx + 16;
  };
  const bannerHeight = () => (unavailableFallback() ? 40 : 0);

  const rightTitle = () => {
    if (query().trim().length > 0) return t("modelPicker.searchResults");
    if (resolvedKey() === "__favorites__") return t("modelPicker.favorites");
    if (resolvedKey() === "__recent__") return t("modelPicker.recent");
    return currentGroup()?.label ?? t("modelPicker.modelsFallback");
  };

  const levels = () => {
    const raw = props.thinkingLevels ?? [];
    return raw.length > 0 ? raw : ["low", "medium", "high"];
  };

  return (
    <>
      <If when={needsModelSetup()}>
        <NativeTooltip text={t("modelPicker.connectTooltip")} disabled={props.tooltipDisabled} testID="tooltip-model-picker">
          <NativePressButton
            testID={props.triggerTestID ?? "model-picker-trigger"}
            accessibilityLabel={emptyText()}
            onPress={openSetup}
            class="h-[30px] shrink-0 rounded-full px-2.5 flex-row items-center gap-1.5"
          >
            <Icon name="plus" size={12} tone="muted" />
            <Text class="shrink-0 text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
              {emptyText()}
            </Text>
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
      trigger={({ measure, toggle, warmAnchor }) => (
        <NativeTooltip
          text={t("modelPicker.triggerTooltip")}
          keys={["⇧", "⌘", "M"]}
          disabled={props.tooltipDisabled ?? props.open}
          testID="tooltip-model-picker"
        >
          <NativePressButton
            testID={props.triggerTestID ?? "model-picker-trigger"}
            active={props.open}
            onHover={warmAnchor}
            onPressDown={toggle}
            accessibilityLabel={[t("modelPicker.switchLabel"), props.selectedLabel, !props.unset ? effortDisplayLabel(props.selectedEffort) : ""].filter(Boolean).join(t("core.commaSep"))}
            class="h-[30px] min-w-0 shrink rounded-full px-2.5 flex-row items-center gap-1.5"
          >
            {measure}
            <ModelMark
              provider={props.selectedProvider}
              modelId={props.selectedModelId ?? props.selectedLabel}
              size={15}
              ink="fg"
            />
            <Text
              class="min-w-0 shrink text-[13.5px] font-medium text-foreground"
              style={{ numberOfLines: 1, maxWidth: MODEL_LABEL_MAX_PX }}
            >
              {props.selectedLabel}
            </Text>
            <If when={!props.unset}>
              <Text class="shrink-0 text-[13.5px] text-muted-foreground">{effortDisplayLabel(props.selectedEffort)}</Text>
            </If>
            <If when={offersFast() && fastModeEnabled()}>
              <View testID="model-fast-indicator" accessibilityLabel={t("modelPicker.fastEnabled")} class="shrink-0">
                <Icon name="zap" size={12} tone="muted" />
              </View>
            </If>
          </NativePressButton>
        </NativeTooltip>
      )}
    >
      <View class="w-full">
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
              <If when={favorites().length > 0}>
                <OptionRow
                  testID="provider-tab-favorites"
                  icon={<Icon name="sparkles" size={OPTION_ROW.iconPx} tone="fg" />}
                  label={t("modelPicker.favorites")}
                  selected={resolvedKey() === "__favorites__" && !searching()}
                  onPressDown={() => {
                    query.set("");
                    activeKey.set("__favorites__");
                  }}
                  trailing={<OptionDetail text={String(favorites().length)} />}
                />
              </If>
              <If when={recent().length > 0}>
                <OptionRow
                  testID="provider-tab-recent"
                  icon={<Icon name="star" size={OPTION_ROW.iconPx} tone="fg" />}
                  label={t("modelPicker.recent")}
                  selected={resolvedKey() === "__recent__" && !searching()}
                  onPressDown={() => {
                    query.set("");
                    activeKey.set("__recent__");
                  }}
                  trailing={<OptionDetail text={String(recent().length)} />}
                />
              </If>
              <Each of={groups()} key={(g) => g.key}>
                {(g) => (
                  <OptionRow
                    testID={`model-provider-${g().key}`}
                    icon={<SourceMark provider={g().key} size={OPTION_ROW.iconPx} />}
                    label={g().label}
                    selected={resolvedKey() === g().key && !searching()}
                    onPressDown={() => {
                      query.set("");
                      activeKey.set(g().key);
                    }}
                    trailing={<OptionDetail text={String(g().models.length)} />}
                  />
                )}
              </Each>
            </AppScroll>
          </View>
          <AppScroll fadeEdges class="flex-1 min-w-0" contentClass="p-2 pt-1">
            <OptionHeading label={rightTitle()} />
            <If when={rightModels().length === 0}>
              <Text class="px-3 py-8 text-center text-[13px] text-muted-foreground">{t("modelPicker.emptyMatch")}</Text>
            </If>
            <Each of={rightModels()} key={(m) => `${resolvedKey()}:${m.provider}:${m.modelId}`}>
              {(m) => (
                <ModelRow
                  testID={`model-option-${m().modelId}`}
                  provider={m().provider}
                  modelId={m().modelId}
                  label={m().label}
                  checked={isCurrent(m().provider, m().modelId, m().label)}
                  onPress={() => choose(m())}
                />
              )}
            </Each>
          </AppScroll>
        </View>
        <EffortRail
          levels={levels()}
          active={props.selectedEffort}
          showFast={offersFast()}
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
