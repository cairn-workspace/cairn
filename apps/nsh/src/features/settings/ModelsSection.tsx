import { estimateModelsSplitWidth, modelsSplitCardHeight, modelsSplitLayout, seedSettingsWidth } from "../../lib/window-layout";
import { fieldWidth, isPhone } from "../../lib/phone";
import { cleanup, computed, effect, signal, Text, untracked, View, windowSize } from "nsh";
import { Button, Input } from "nsh/base";
import { isFreeModel, stripFreeModelLabel } from "../../../../../packages/shared/src/models/model-display";
import { ACCOUNT_VENDORS, PROVIDER_SOLD_BY } from "../../../../../packages/shared/src/models/runner-accounts";
import type { CairnMachine, MachineAccountEntry, ModelCatalogItem } from "../../api/types";
import { t } from "../../i18n";
import { modelsCollectionState, ModelsLoadingRows } from "../shell/AsyncCollection";
import { isConflict } from "../../lib/request-error";
import {
  accountDisplay,
  accountsOnHosts,
  accountQuotaStatusTagKey,
  accountVendorOf,
  configuredProviderKeySet,
  connectedAccountsOnHosts,
  isNonRunnableModelSource,
  isUnconnectedVendorSource,
  accountQuotaBodyHeightPx,
  accountQuotaSlotCount,
  QUOTA_STACK_GAP_PX,
  doubaoEmptyModelsReason,
  sourceOfVendor,
} from "../../lib/accounts";
import { defaultEffortFor, providerName } from "../../lib/format";
import {
  isModelUnavailable,
  pickFallbackAvailableModel,
  projectsWithModelOverride,
} from "../../lib/model-settings";
import { buildProviderOrderPayload, sortByProviderOrder } from "../../lib/provider-order";
import {
  beginAccountLogin,
  bootstrapData,
  catalogLabel,
  favoriteModelRows,
  modelCatalog,
  modelMetaOf,
  requestQuotaEnsureFresh,
  pendingAddProvider,
  pickableModelGroups,
  providerOrderOverride,
  refreshAllAccountLogins,
  refreshBootstrapQuiet,
  renameMachineAccount,
  reorderMachineAccounts,
  reorderProviders,
  resetProjectModelOverride,
  saveCoordinator,
  SERVER_HOST_ID,
  settingsQuery,
  showToast,
  switchMachineAccount,
  testModelConnection,
  appZoom,
} from "../../store/app-store";
import { MultiAccountPolicyRow } from "./MultiAccountPolicyRow";
import { ReorderableRow, reorderIds } from "../../ui/drag-reorder";
import { ClippedText } from "../../ui/clipped-text";
import { useFallibleAction } from "../../ui/fallible-action";
import { EmptyLine, InlineErrorSlot } from "../../ui/feedback";
import { Icon, MachineMark, ModelMark, SourceMark } from "../../ui/icons";
import { ConnectionTest } from "../../ui/connection-test";
import { LoadingLine } from "../../ui/loading";
import { MacButton, SettingsGroup, SettingsRow, Tag } from "../../ui/primitives";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, RowMenuButton, SheetButton, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";
import { FILL, ELEVATION, HOVER_FADE } from "../../ui/surface-tokens";
import {
  AccountQuotaBodyContent,
  AccountStatusTag,
  accountDisplayHosts,
  activeDoubaoWebQuotaLogin,
  beginDoubaoWebQuotaSync,
  DetectedAccountImportRow,
  hostTitle,
  removeAccount,
  signInItems,
} from "./AccountParts";
import { FavoriteModelsPane } from "../conversation/FavoriteModelsGroup";
import { FavoriteStar } from "../conversation/FavoriteStar";
import { LimitResetRow } from "./LimitResetRow";
import { ModelPickerControl } from "../conversation/ModelPickerControl";
import { ApiKeyProviderCard } from "./ApiKeyProviderCard";
import { AddProviderSheet } from "./ProviderChoices";
import { AppScroll } from "../../ui/app-scroll";

interface Offer {
  key: string;
  label: string;
  models: ModelCatalogItem[];
}

interface Source extends Offer {
  vendor: string | null;
  offers: Offer[];
}


const sources = computed<Source[]>(() => {
  const byKey = new Map<string, Source>();
  const hosts = accountDisplayHosts();
  const configuredProviders = bootstrapData()?.providers?.providers ?? [];
  const configuredProviderKeys = configuredProviderKeySet(configuredProviders);
  const sourceOf = (key: string, label: string) => {
    const vendor = accountVendorOf(key);
    const made: Source = byKey.get(key) ?? { key, label, vendor, models: [], offers: [] };
    byKey.set(key, made);
    return made;
  };
  for (const group of modelCatalog()) {
    if (group.key === "favorites" || group.key === "auto") continue;
    if (group.models.length === 0) continue;
    const key = PROVIDER_SOLD_BY[group.key] ?? group.key;
    if (isUnconnectedVendorSource(group.key, configuredProviderKeys, hosts)) continue;
    // Vendor sources with connected accounts still show their catalog models when the
    // source is temporarily non-runnable: ModelLine already renders the unavailable badge
    // instead of hiding every model behind a misleading empty-offers placeholder line.
    if (group.runnable !== true) {
      const v = accountVendorOf(key);
      if (!v || connectedAccountsOnHosts(hosts, v).length === 0) continue;
    }
    const label = providerName(group.key, group.label);
    const source = sourceOf(key, key === group.key ? label : providerName(key));
    source.offers.push({ key: group.key, label, models: group.models });
    source.models.push(...group.models);
  }
  for (const vendor of ACCOUNT_VENDORS) {
    if (connectedAccountsOnHosts(hosts, vendor).length === 0) continue;
    if (![...byKey.values()].some((s) => s.vendor === vendor)) {
      sourceOf(sourceOfVendor(vendor), providerName(vendor));
    }
  }
  const listed = [...byKey.values()];
  const defaultOrdered = [...listed.filter((s) => s.vendor), ...listed.filter((s) => !s.vendor)];
  const savedOrder =
    providerOrderOverride() ??
    bootstrapData()?.providerOrder ??
    bootstrapData()?.providers?.providerOrder ??
    bootstrapData()?.providers?.order ??
    [];
  return sortByProviderOrder(defaultOrdered, (s) => s, savedOrder, configuredProviders);
});

type Route = { provider: string; modelId: string; level: string | null; tier?: string | null };

function DefaultModel(props: { onAddProvider: () => void }) {
  const pickerOpen = signal(false);
  const pending = signal<Route | null>(null);
  const settings = () => bootstrapData()?.routingSettings;
  const rule = () => settings()?.rules.find((r) => r.use === "coordinator");
  const saved = (): Route | null => {
    const explicit = rule();
    const to = explicit ?? settings()?.coordinatorDefault;
    if (!to?.provider || !to.modelId) return null;
    const configuredKeys = configuredProviderKeySet(bootstrapData()?.providers?.providers);
    if (isUnconnectedVendorSource(to.provider, configuredKeys, accountDisplayHosts())) return null;
    if (!explicit && isNonRunnableModelSource(to.provider, modelCatalog())) return null;
    return { provider: to.provider, modelId: to.modelId, level: explicit?.thinkingLevel ?? null, tier: explicit?.serviceTier };
  };
  const route = () => pending() ?? saved();
  const entry = () => modelMetaOf(route());
  const label = () => {
    const to = route();
    return to?.modelId ? (entry()?.label ?? catalogLabel(to.provider, to.modelId)) : t("models.unselected");
  };

  const save = async (next: Route) => {
    if (pending()) return;
    pending.set(next);
    try {
      await saveCoordinator(next.provider, next.modelId, next.level, rule()?.updatedAt, next.tier);
    } catch (err) {
      const moved = isConflict(err);
      if (moved) await refreshBootstrapQuiet();
      showToast(moved ? t("models.defaultConflict") : t("models.defaultSaveFailed"));
    } finally {
      pending.set(null);
    }
  };
  const unavailable = () => isModelUnavailable(route(), modelCatalog(), settings()?.ruleIssues);
  const fallback = () => (unavailable() ? pickFallbackAvailableModel(modelCatalog(), route()) : null);
  const needsSetup = () => pickableModelGroups().length === 0 && (!route() || sources().length === 0);

  return (
    <SettingsGroup title={t("models.defaultGroup")}>
      <SettingsRow
        label={t("models.defaultLabel")}
        description={
          needsSetup()
            ? t("models.defaultHintEmpty")
            : unavailable()
              ? t("models.defaultHintUnavailable")
              : t("models.defaultHintActive")
        }
      >
        <View class="flex-row items-center gap-2">
          <If when={needsSetup() ? null : fallback()}>
            {(fb) => (
              <MacButton
                testID="route-model-switch-fallback"
                label={t("models.switchFallback", { label: fb().label })}
                disabled={pending() !== null}
                onPress={() => void save({ provider: fb().provider, modelId: fb().modelId, level: defaultEffortFor(fb().thinkingLevels, fb().thinkingDefault) })}
              />
            )}
          </If>
          <ModelPickerControl
            open={pickerOpen()}
            onOpenChange={(open) => pickerOpen.set(open)}
            unset={!route()}
            selectedProvider={route()?.provider}
            selectedModelId={route()?.modelId}
            selectedLabel={label()}
            selectedEffort={route()?.level ?? null}
            thinkingLevels={entry()?.thinkingLevels}
            thinkingDefault={entry()?.thinkingDefault}
            placement="bottom"
            align="end"
            zoom={appZoom()}
            offset={8}
            popoverTestID="default-model-picker"
            triggerTestID="route-model"
            emptyLabel={t("models.emptyConnect")}
            onSetupModel={props.onAddProvider}
            onChooseModel={(m) => {
              void save({ provider: m.provider, modelId: m.modelId, level: defaultEffortFor(m.thinkingLevels, m.thinkingDefault) });
            }}
            selectedTier={route()?.tier}
            onChooseTier={(tier) => {
              const to = route();
              if (to) void save({ ...to, tier });
            }}
            onChooseEffort={(level) => {
              const to = route();
              if (to) void save({ ...to, level });
            }}
          />
        </View>
      </SettingsRow>
    </SettingsGroup>
  );
}

interface RenameTarget {
  hostId: string;
  vendor: string;
  accountId: string;
  initial: string;
}

const renameTarget = signal<RenameTarget | null>(null);

function RenameAccountSheet() {
  const value = signal("");
  const renameAction = useFallibleAction({ resetOn: () => [renameTarget()?.accountId, value()] });
  const target = () => renameTarget();
  const close = () => {
    value.set("");
    renameAction.clearError();
    renameTarget.set(null);
  };
  const submit = async () => {
    const current = target();
    if (!current) return;
    const next = (value().trim() || current.initial).trim();
    if (!next) return;
    const ok = await renameAction.run(
      async () => {
        const saved = await renameMachineAccount(current.hostId, current.vendor, current.accountId, next);
        return saved ? { ok: true } : { ok: false, error: t("models.renameFailed") };
      },
      { fallbackError: t("models.renameFailed") },
    );
    if (ok) close();
  };
  return (
    <FormSheet
      testID="account-rename-sheet"
      open={target() !== null}
      icon={<Icon name="user" size={18} tone="fg" />}
      title={t("models.renameTitle")}
      confirm={t("models.renameSave")}
      busy={renameAction.pending()}
      disabled={!(value().trim() || target()?.initial?.trim())}
      error={renameAction.error()}
      onDismissError={renameAction.clearError}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("models.renameLabel")} hint={t("models.renameHint")}>
          <Input
            testID="account-rename-input"
            autoFocus
            value={value()}
            onChange={(e) => value.set(e.value)}
            onSubmit={() => void submit()}
            placeholder={target()?.initial ?? t("models.renamePlaceholder")}
            class={SHEET_INPUT}
            style={{ width: fieldWidth(220) }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

function AccountRow(props: {
  host: CairnMachine;
  vendor: string;
  account: MachineAccountEntry;
  current: boolean;
  canReorder: boolean;
  switching: boolean;
  switchDisabled: boolean;
  barWidth?: number;
  onSwitch: () => void;
  onReorder: (draggedId: string, targetId: string, edge: "before" | "after") => void;
}) {
  const info = () => accountDisplay(props.account, props.vendor);
  const statusTagKey = () => accountQuotaStatusTagKey(props.account);
  return (
    <ReorderableRow
      group={`account-order:${props.host.id}:${props.vendor}`}
      id={props.account.id}
      disabled={!props.canReorder || !props.host.online}
      indicatorInset={4}
      testID={`account-${props.host.id}-${props.account.id}`}
      preview={
        <View class={`h-8 flex-row items-center gap-2 rounded-[8px] bg-card px-2.5 ${ELEVATION.floating}`}>
          <SourceMark provider={props.vendor} size={14} />
          <Text class="text-[13px] text-foreground">{info().primary}</Text>
        </View>
      }
      onReorder={props.onReorder}
      class="gap-1 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <View class="min-h-[30px] flex-row items-center gap-2">
        <View class="min-w-0 flex-1">
          <View class="flex-row items-center gap-1.5 min-w-0">
            <ClippedText testID={`account-name-${props.account.id}`} class="text-[13px] text-foreground" text={info().primary} />
            <If when={info().secondary}>
              {(sec) => (
                <ClippedText class="text-[12px] text-muted-foreground" text={sec()} />
              )}
            </If>
            <If when={props.account.plan}>
              {(plan) => (
                <Text
                  testID={`account-plan-${props.account.id}`}
                  class="shrink-0 rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[11px] text-foreground/80"
                >
                  {plan()}
                </Text>
              )}
            </If>
            <If when={props.account.hostLogin === true}>
              <Text
                testID={`account-host-badge-${props.account.id}`}
                class="shrink-0 rounded-[5px] bg-foreground/[0.06] px-1.5 py-[1px] text-[11px] text-muted-foreground"
              >
                {t("models.hostLoginBadge")}
              </Text>
            </If>
          </View>
        </View>
        <If when={statusTagKey()}>
          {(key) => <AccountStatusTag testID={`account-status-tag-${props.account.id}`} label={t(key())} />}
        </If>
        <If when={props.current}>
          <Text class="px-2 text-[12px] text-muted-foreground">{t("models.inUse")}</Text>
        </If>
        <If when={!props.current}>
          <MacButton
            testID={`account-use-${props.account.id}`}
            label={t("models.use")}
            busy={props.switching}
            disabled={!props.host.online || props.switchDisabled}
            onPress={props.onSwitch}
          />
        </If>
        <RowMenuButton
          testID={`account-menu-${props.account.id}`}
          accessibilityLabel={t("models.moreActions", { name: info().primary })}
          menu={() => [
            {
              label: t("models.actionRename"),
              disabled: !props.host.online,
              onSelect: () =>
                renameTarget.set({
                  hostId: props.host.id,
                  vendor: props.vendor,
                  accountId: props.account.id,
                  initial: info().primary,
                }),
            },
            ...(props.vendor === "doubao"
              ? [
                  {
                    label: t("models.actionWebQuotaSync"),
                    disabled: !props.host.online,
                    onSelect: () =>
                      void beginDoubaoWebQuotaSync({
                        hostId: props.host.id,
                        hostName: hostTitle(props.host),
                        accountId: props.account.id,
                        label: info().primary,
                        window: "settings",
                      }),
                  },
                ]
              : []),
            {
              label: t("models.actionRelogin"),
              disabled: !props.host.online,
              onSelect: () =>
                void beginAccountLogin({
                  hostId: props.host.id,
                  hostName: hostTitle(props.host),
                  vendor: props.vendor,
                  window: "settings",
                  accountId: props.account.id,
                }),
            },
            { type: "separator" },
            {
              label: t("models.actionRemove"),
              destructive: true,
              disabled: !props.host.online,
              onSelect: () => void removeAccount(props.host, props.vendor, props.account),
            },
          ]}
        />
      </View>
      <View
        testID={`account-quota-body-${props.account.id}`}
        class="flex-col"
        style={
          props.vendor === "doubao"
            ? { minHeight: accountQuotaBodyHeightPx(accountQuotaSlotCount(props.account, props.vendor), QUOTA_STACK_GAP_PX) }
            : { height: accountQuotaBodyHeightPx(accountQuotaSlotCount(props.account, props.vendor), QUOTA_STACK_GAP_PX) }
        }
      >
        <AccountQuotaBodyContent
          account={props.account}
          accountId={props.account.id}
          vendor={props.vendor}
          hostId={props.host.id}
          hostName={hostTitle(props.host)}
          hostOnline={props.host.online}
          supportsQuota={info().supportsQuota}
          barWidth={props.barWidth ?? 72}
          gapClass="gap-1"
        />
      </View>
      <LimitResetRow host={props.host} vendor={props.vendor} account={props.account} name={info().primary} />
    </ReorderableRow>
  );
}

function VendorAccounts(props: { vendor: string; barWidth?: number }) {
  const held = () => accountsOnHosts(accountDisplayHosts(), props.vendor);
  const offers = () => signInItems(props.vendor, "settings");
  const switchAction = useFallibleAction<string>({ resetOn: () => props.vendor });
  return (
    <View testID="vendor-accounts" class="gap-1">
      <View class="h-7 flex-row items-center justify-between">
        <Text class="text-[12px] font-medium text-muted-foreground">{t("models.accountsHeading")}</Text>
        <If when={offers().length > 0}>
          <MacButton testID="account-add" label={t("models.addAccount")} menu={offers} />
        </If>
      </View>
      <If when={held().length === 0 && modelsCollectionState(0) === "loading"}>
        <View testID="models-loading-accounts" class="py-2">
          <LoadingLine label={t("asyncCollection.loadingModels")} />
        </View>
      </If>
      <If when={held().length === 0 && modelsCollectionState(0) === "empty"}>
        <EmptyLine testID="models-empty-accounts" text={t("models.emptyAccounts")} class="py-2" />
      </If>
      <Each of={held()} key={(h) => h.host.id}>
        {(h) => (
          <View class="pt-1">
            <View class="h-6 flex-row items-center gap-1.5">
              <MachineMark machine={h().host} size={20} />
              <Text class="text-[12px] font-medium text-foreground">{hostTitle(h().host)}</Text>
              <If when={!h().host.online}>
                <Text class="text-[11px] text-muted-foreground">{t("models.offline")}</Text>
              </If>
              <If when={h().host.id === SERVER_HOST_ID}>
                <Text class="text-[11px] text-muted-foreground">{t("models.coordinatorOnly")}</Text>
              </If>
            </View>
            <View class="pl-[26px]">
              <Each of={h().slot.accounts} key={(a) => a.id}>
                {(a) => (
                  <AccountRow
                    host={h().host}
                    vendor={props.vendor}
                    account={a()}
                    canReorder={h().slot.accounts.length > 1}
                    current={h().slot.activeAccountId === a().id || h().slot.accounts.length === 1}
                    barWidth={props.barWidth}
                    switching={switchAction.pendingKey() === `${h().host.id}:${a().id}`}
                    switchDisabled={switchAction.pending()}
                    onSwitch={() => {
                      const info = accountDisplay(a(), props.vendor);
                      void switchAction.run(
                        async () => {
                          const ok = await switchMachineAccount(h().host.id, props.vendor, a().id, info.primary);
                          return ok ? { ok: true } : { ok: false, error: t("models.switchFailed") };
                        },
                        { key: `${h().host.id}:${a().id}`, fallbackError: t("models.switchFailed") },
                      );
                    }}
                    onReorder={(draggedId, targetId, edge) => {
                      const ids = h().slot.accounts.map((item) => item.id);
                      const nextIds = reorderIds(ids, draggedId, targetId, edge);
                      void reorderMachineAccounts(h().host.id, props.vendor, nextIds);
                    }}
                  />
                )}
              </Each>
              <If when={h().slot.accounts.length === 0 ? h().slot.detected : null}>
                {(found) => (
                  <DetectedAccountImportRow
                    host={h().host}
                    vendor={props.vendor}
                    identity={found().identity ?? undefined}
                  />
                )}
              </If>
            </View>
          </View>
        )}
      </Each>
      <InlineErrorSlot
        compact
        slotHeight={36}
        slotTestID="vendor-accounts-error-slot"
        testID="vendor-accounts-error"
        message={switchAction.error()}
        onDismiss={switchAction.clearError}
      />
      <View class="pt-1.5">
        <MultiAccountPolicyRow vendor={props.vendor} />
      </View>
    </View>
  );
}

function SourceRow(props: {
  source: Source;
  active: boolean;
  canReorder: boolean;
  onPick: () => void;
  onReorder: (draggedId: string, targetId: string, edge: "before" | "after") => void;
}) {
  return (
    <ReorderableRow
      group="provider-order"
      id={props.source.key}
      disabled={!props.canReorder}
      indicatorInset={6}
      preview={
        <View class={`h-8 flex-row items-center gap-2 rounded-[8px] bg-card px-2.5 ${ELEVATION.floating}`}>
          <SourceMark provider={props.source.key} size={15} />
          <Text class="text-[13px] text-foreground">{props.source.label}</Text>
        </View>
      }
      onReorder={props.onReorder}
    >
      <Button
        testID={`source-${props.source.key}`}
        selected={props.active}
        onPress={props.onPick}
        style={{ borderCurve: "continuous" }}
        class={`h-8 w-full flex-row items-center gap-2 rounded-[8px] px-2.5 ${
          props.active ? FILL.selected : "hover:bg-foreground/[0.055]"
        }`}
      >
        <SourceMark provider={props.source.key} size={15} />
        <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
          {props.source.label}
        </Text>
      </Button>
    </ReorderableRow>
  );
}

function ModelLine(props: {
  model: ModelCatalogItem;
  providerId?: string;
  subscriptionVendor?: string | null;
  onPinSource?: () => void;
}) {
  const canTest = () => Boolean(props.providerId || props.subscriptionVendor) && props.model.runnable !== false;
  const isFree = () => props.model.free === true || isFreeModel(props.model.modelId, props.model.label);
  const displayLabel = () => (isFree() ? stripFreeModelLabel(props.model.label) : props.model.label);

  return (
    <View class="group h-8 flex-row items-center gap-2">
      <ModelMark provider={props.model.provider} modelId={props.model.modelId} size={15} />
      <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
        {displayLabel()}
      </Text>
      <If when={isFree()}>
        <Tag testID={`model-free-badge-${props.model.modelId}`} label="Free" />
      </If>
      <If when={props.model.runnable === false}>
        <Text class="shrink-0 text-[11px] text-muted-foreground">{t("models.unavailable")}</Text>
      </If>
      <If when={props.model.runnable !== false}>
        <FavoriteStar
          testID={`model-favorite-${props.model.modelId}`}
          model={props.model}
          onToggle={props.onPinSource}
        />
      </If>
      <If when={canTest()}>
        <ConnectionTest
          inRow
          testID={`model-test-${props.model.modelId}`}
          label={t("models.test")}
          accessibilityLabel={t("models.testModel", { label: props.model.label })}
          subject={props.model.modelId}
          run={() =>
            testModelConnection({
              providerId: props.providerId,
              subscriptionVendor: props.subscriptionVendor,
              modelId: props.model.modelId,
              label: props.model.label,
            })
          }
        />
      </If>
    </View>
  );
}

function OfferModels(props: { offer: Offer; titled: boolean; onPinSource?: () => void }) {
  const endpoint = () =>
    (bootstrapData()?.providers?.providers ?? []).find((p) => (p.providerId ?? p.id) === props.offer.key) ?? null;
  const vendor = () => accountVendorOf(props.offer.key);
  return (
    <View class="gap-0.5">
      <View class="min-h-7 flex-row items-center gap-2">
        <Text class="text-[12px] font-medium text-muted-foreground">
          {props.titled ? props.offer.label : t("models.offerFallback")} · {props.offer.models.length}
        </Text>
        <If when={endpoint()?.baseUrl}>
          {(url) => (
            <ClippedText class="text-[11px] text-muted-foreground" boxClass="flex-1" text={url()} />
          )}
        </If>
      </View>
      <Each of={props.offer.models} key={(m) => m.id}>
        {(m) => (
          <ModelLine
            model={m()}
            providerId={endpoint()?.id}
            subscriptionVendor={!endpoint()?.id ? vendor() : null}
            onPinSource={props.onPinSource}
          />
        )}
      </Each>
    </View>
  );
}

function ProjectModelOverrides() {
  const resetAction = useFallibleAction<string>();
  const rows = () => projectsWithModelOverride(bootstrapData()?.projects ?? []);

  const reset = (projectId: string) => {
    void resetAction.run(
      async () => {
        const ok = await resetProjectModelOverride(projectId);
        return ok ? { ok: true } : { ok: false, error: t("models.resetOverrideFailed") };
      },
      { key: projectId, fallbackError: t("models.resetOverrideFailed") },
    );
  };

  return (
    <If when={rows().length > 0}>
      <View testID="project-model-overrides">
        <SettingsGroup title={t("models.projectOverridesGroup")}>
          <Each of={rows()} key={(r) => r.project.id}>
            {(row) => {
              const provider = () => row().override.provider ?? "";
              const modelId = () => row().override.modelId ?? "";
              const label = () => row().override.label ?? catalogLabel(provider(), modelId());
              return (
                <SettingsRow label={row().project.name} description={label()}>
                  <View class="flex-row items-center gap-2">
                    <ModelMark provider={provider()} modelId={modelId()} size={15} />
                    <MacButton
                      testID={`project-model-reset-${row().project.id}`}
                      label={t("models.resetToDefault")}
                      busy={resetAction.pendingKey() === row().project.id}
                      disabled={resetAction.pending()}
                      onPress={() => reset(row().project.id)}
                    />
                  </View>
                </SettingsRow>
              );
            }}
          </Each>
        </SettingsGroup>
        <InlineErrorSlot
          compact
          slotHeight={36}
          slotTestID="project-model-overrides-error-slot"
          testID="project-model-overrides-error"
          message={resetAction.error()}
          onDismiss={resetAction.clearError}
        />
      </View>
    </If>
  );
}

export function ModelsSection(props: { viewportHeight?: number } = {}) {
  effect(() => {
    requestQuotaEnsureFresh("open", "panel_open");
  });
  const initialFavorites = untracked(favoriteModelRows);
  const initialSources = untracked(sources);
  const picked = signal(
    initialFavorites.length > 0 ? "__favorites__" : (initialSources[0]?.key ?? ""),
  );
  const adding = signal(false);
  const retryingProbe = signal(false);
  const doubaoEmptyScanAction = useFallibleAction();
  const doubaoEmptyReason = computed(() => doubaoEmptyModelsReason(accountDisplayHosts()));
  const doubaoEmptyTarget = () => {
    const connected = connectedAccountsOnHosts(accountDisplayHosts(), "doubao")[0];
    if (!connected) return null;
    const account =
      connected.slot.accounts.find((a) => a.id === connected.slot.activeAccountId) ??
      connected.slot.accounts[0] ??
      null;
    return { host: connected.host, account };
  };
  const doubaoEmptyActive = () => {
    const target = doubaoEmptyTarget();
    if (!target) return null;
    return activeDoubaoWebQuotaLogin({ hostId: target.host.id, accountId: target.account?.id });
  };
  const doubaoEmptyBusy = () => {
    const state = doubaoEmptyActive()?.status.state;
    return doubaoEmptyScanAction.pending() || state === "starting" || state === "scan";
  };
  const startDoubaoEmptyScan = () => {
    const target = doubaoEmptyTarget();
    if (!target || !target.host.online || doubaoEmptyBusy()) return;
    void doubaoEmptyScanAction.run(
      () =>
        beginDoubaoWebQuotaSync({
          hostId: target.host.id,
          hostName: hostTitle(target.host),
          accountId: target.account?.id,
          label: target.account ? accountDisplay(target.account, "doubao").primary : undefined,
          window: "settings",
        }),
      { fallbackError: t("accountParts.quotaWebFailed") },
    );
  };
  const retryDoubaoProbe = async () => {
    if (retryingProbe()) return;
    retryingProbe.set(true);
    try {
      await refreshAllAccountLogins();
    } finally {
      retryingProbe.set(false);
    }
  };
  let mounted = true;
  cleanup(() => {
    mounted = false;
  });
  effect(() => {
    if (!pendingAddProvider()) return;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!mounted || !pendingAddProvider()) return;
        pendingAddProvider.set(false);
        adding.set(true);
      });
    });
  });
  const filter = () => settingsQuery().trim().toLowerCase();
  const shown = computed(() =>
    sources().flatMap((s) => {
      const matches = (m: ModelCatalogItem) =>
        `${s.label} ${s.key} ${m.label} ${m.modelId}`.toLowerCase().includes(filter());
      const offers = s.offers
        .map((o) => ({ ...o, models: o.models.filter(matches) }))
        .filter((o) => o.models.length > 0);
      return !filter() || offers.length > 0 || s.label.toLowerCase().includes(filter())
        ? [{ ...s, offers }]
        : [];
    }),
  );
  const favorites = () => favoriteModelRows();
  const isFavoritesActive = () =>
    !filter() && (picked() === "__favorites__" || (picked() === "" && favorites().length > 0));
  const current = () =>
    shown().find((s) => s.key === picked() || s.offers.some((offer) => offer.key === picked())) ??
    shown()[0] ??
    null;
  const hasSplitContent = () => sources().length > 0 || favorites().length > 0;
  const canReorderProviders = () => !filter() && sources().length > 1;
  const measuredSplitWidth = signal(0);
  const headerBlockHeight = signal(0);
  const titleRowHeight = signal(0);
  const splitWidth = () =>
    measuredSplitWidth() > 0
      ? measuredSplitWidth()
      : estimateModelsSplitWidth(seedSettingsWidth(windowSize().width, appZoom()));
  const splitLayout = () => modelsSplitLayout(splitWidth(), isPhone);
  const measuredTopOffset = () => {
    const h = headerBlockHeight();
    const t = titleRowHeight();
    if (h <= 0 && t <= 0) return undefined;
    // TopBar (52) + content pt-2 (8) + header + gap-5 (20) + section title + gap-1.5 (6)
    return 52 + 8 + h + 20 + t + 6;
  };
  const cardHeight = () =>
    modelsSplitCardHeight(props.viewportHeight ?? 0, {
      stacked: splitLayout().stacked,
      hasProjectOverrides: projectsWithModelOverride(bootstrapData()?.projects ?? []).length > 0,
      measuredTopOffset: measuredTopOffset(),
    });

  return (
    <View class="gap-5">
      <View
        class="gap-5"
        onLayout={(e) => {
          const next = Math.round(e.bounds.size.height);
          if (next > 0 && Math.abs(next - untracked(headerBlockHeight)) >= 1) headerBlockHeight.set(next);
        }}
      >
        <DefaultModel onAddProvider={() => adding.set(true)} />
        <ProjectModelOverrides />
      </View>
      <View class="gap-1.5">
        <Text
          class="px-3.5 text-[13px] font-medium text-foreground"
          onLayout={(e) => {
            const next = Math.round(e.bounds.size.height);
            if (next > 0 && Math.abs(next - untracked(titleRowHeight)) >= 1) titleRowHeight.set(next);
          }}
        >
          {t("models.title")}
        </Text>
        <View
          testID="models-split-card"
          onLayout={(e) => measuredSplitWidth.set(e.bounds.size.width)}
          class={`${splitLayout().stacked ? "" : "flex-row"} overflow-hidden rounded-[16px] bg-card`}
          style={{ ...(cardHeight() !== undefined ? { height: cardHeight() } : {}), borderCurve: "continuous" }}
        >
          <If when={modelsCollectionState(hasSplitContent() ? 1 : 0) === "loading"}><ModelsLoadingRows /></If>
          <If when={modelsCollectionState(hasSplitContent() ? 1 : 0) === "empty"}>
            <View testID="models-empty-sources" class="flex-1 items-center justify-center px-8 py-10">
              <If when={!filter()}>
                <View class="w-full max-w-[340px] items-center gap-3">
                  <View class="h-11 w-11 items-center justify-center rounded-[12px] border border-foreground/[0.10] bg-foreground/[0.045]" style={{ borderCurve: "continuous" }}>
                    <Icon name="layers" size={20} tone="muted" />
                  </View>
                  <View class="items-center gap-1">
                    <Text class="text-center text-[14px] font-medium text-foreground">
                      {t("models.emptyTitle")}
                    </Text>
                    <Text class="text-center text-[12px] leading-[18px] text-muted-foreground">
                      {t("models.emptySubtitle")}
                    </Text>
                  </View>
                  <Button
                    testID="provider-add"
                    onPress={() => adding.set(true)}
                    style={{ borderCurve: "continuous" }}
                    class={`mt-1 h-8 flex-row items-center justify-center gap-1.5 rounded-[8px] px-3.5 ${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`}
                  >
                    <Icon name="plus" size={16} tone="primary-fg" />
                    <Text class="text-[13px] font-medium text-primary-foreground">{t("models.addProvider")}</Text>
                  </Button>
                  <View testID="models-empty-import-slot" class="mt-0.5 min-h-[20px] w-full items-center justify-center" />
                </View>
              </If>
              <If when={Boolean(filter())}>
                <EmptyLine text={t("models.noMatch")} align="center" />
              </If>
            </View>
          </If>
          <If when={hasSplitContent()}>
            <View
              style={splitLayout().stacked ? { maxHeight: 200 } : { width: splitLayout().providerListWidth }}
              class={`${splitLayout().stacked ? "border-b-[0.5px]" : "border-r-[0.5px]"} shrink-0 border-hairline p-2 gap-2`}
            >
              <AppScroll fadeEdges class="flex-1" contentClass="gap-0.5">
                <If when={!filter()}>
                  <Button
                    testID="source-favorites"
                    selected={isFavoritesActive()}
                    onPressDown={() => picked.set("__favorites__")}
                    onPress={() => picked.set("__favorites__")}
                    style={{ borderCurve: "continuous" }}
                    class={`h-8 w-full flex-row items-center gap-2 rounded-[8px] px-2.5 ${
                      isFavoritesActive() ? FILL.selected : "hover:bg-foreground/[0.055]"
                    }`}
                  >
                    <Icon name="star" size={15} tone={isFavoritesActive() ? "fg" : "muted"} />
                    <Text class="min-w-0 flex-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
                      {t("models.favoritesTab")}
                    </Text>
                    <If when={favorites().length > 0}>
                      <Text
                        class="shrink-0 font-mono text-[11px] text-muted-foreground"
                        style={{ fontVariant: ["tabular-nums"] }}
                      >
                        {favorites().length}
                      </Text>
                    </If>
                  </Button>
                  <View class="mx-1 my-1.5 border-b-[0.5px] border-hairline" />
                </If>
                <Each of={shown()} key={(s) => s.key}>
                  {(s) => (
                    <SourceRow
                      source={s()}
                      active={!isFavoritesActive() && current()?.key === s().key}
                      canReorder={canReorderProviders()}
                      onPick={() => picked.set(s().key)}
                      onReorder={(draggedId, targetId, edge) => {
                        if (!canReorderProviders()) return;
                        const currentSources = sources();
                        const nextKeys = reorderIds(
                          currentSources.map((item) => item.key),
                          draggedId,
                          targetId,
                          edge,
                        );
                        const byKey = new Map(currentSources.map((item) => [item.key, item]));
                        const configured = bootstrapData()?.providers?.providers ?? [];
                        const nextOrder = buildProviderOrderPayload(
                          nextKeys.flatMap((key) => {
                            const item = byKey.get(key);
                            return item ? [item] : [];
                          }),
                          configured,
                        );
                        void reorderProviders(nextOrder);
                      }}
                    />
                  )}
                </Each>
              </AppScroll>
              <View class="shrink-0 border-t border-foreground/[0.10] pt-2">
                <Button
                  testID="provider-add"
                  onPress={() => adding.set(true)}
                  style={{ borderCurve: "continuous" }}
                  class={`h-8 w-full flex-row items-center justify-center gap-1.5 rounded-[8px] border border-foreground/[0.10] bg-foreground/[0.045] px-2.5 ${HOVER_FADE} hover:bg-foreground/[0.085] active:bg-foreground/[0.14]`}
                >
                  <Icon name="plus" size={16} tone="fg" />
                  <Text class="text-[13px] text-foreground">{t("models.addProviderEllipsis")}</Text>
                </Button>
              </View>
            </View>
            <AppScroll fadeEdges class="flex-1 min-w-0" contentClass="gap-3 p-3.5">
              <If when={isFavoritesActive()}>
                <FavoriteModelsPane
                  onPinTab={() => {
                    if (!picked()) picked.set("__favorites__");
                  }}
                  onInspectProvider={(provider) => picked.set(PROVIDER_SOLD_BY[provider] ?? provider)}
                />
              </If>
              <If when={!isFavoritesActive()}>
              <If when={!current()}>
                <EmptyLine
                  testID="models-empty-sources"
                  text={t("models.noMatch")}
                  align="center"
                  class="py-8"
                />
              </If>
              <If when={current()?.vendor}>{(vendor) => <VendorAccounts vendor={vendor()} barWidth={splitLayout().quotaBarWidth} />}</If>
              <If
                when={(() => {
                  const src = current();
                  if (!src || src.vendor) return null;
                  return (bootstrapData()?.providers?.providers ?? []).find((p) => (p.providerId ?? p.id) === src.key) ?? null;
                })()}
              >
                {(provider) => <ApiKeyProviderCard provider={provider()} onDeleted={() => picked.set("")} />}
              </If>
              <If when={current()}>
                {(source) => (
                  <>
                    <If when={source().offers.length === 0 && (source().vendor !== "doubao" || doubaoEmptyReason().kind === "empty")}>
                      <EmptyLine testID="models-empty-offers" text={t("models.emptyOffers")} />
                    </If>
                    <InlineErrorSlot
                      testID="models-doubao-probe-error"
                      message={
                        source().offers.length === 0 &&
                        source().vendor === "doubao" &&
                        doubaoEmptyReason().kind === "probe-error"
                          ? t("models.doubaoProbeFailed")
                          : null
                      }
                      detail={(() => {
                        const reason = doubaoEmptyReason();
                        return reason.kind === "probe-error" ? (reason.detail ?? undefined) : undefined;
                      })()}
                      onRetry={() => void retryDoubaoProbe()}
                      retryLabel={retryingProbe() ? t("models.retryingProbe") : t("models.retryProbe")}
                      retryTestID="models-doubao-retry-probe"
                    />
                    <If when={source().offers.length === 0 && source().vendor === "doubao" && doubaoEmptyReason().kind === "needs-web-quota"}>
                      <View class="flex-col items-center gap-2.5 py-4">
                        <Text class="text-center text-[12px] text-muted-foreground">
                          {t("models.doubaoModelsNeedQuota")}
                        </Text>
                        <MacButton
                          testID="models-doubao-empty-scan"
                          label={
                            doubaoEmptyActive()?.status.state === "scan"
                              ? t("accountParts.quotaWebWaiting")
                              : doubaoEmptyBusy()
                                ? t("accountParts.quotaWebFetching")
                                : t("accountParts.quotaWebAction")
                          }
                          busy={doubaoEmptyBusy()}
                          disabled={doubaoEmptyBusy() || !doubaoEmptyTarget()?.host.online}
                          onPress={startDoubaoEmptyScan}
                        />
                        <InlineErrorSlot
                          compact
                          slotHeight={36}
                          slotTestID="models-doubao-empty-scan-error-slot"
                          testID="models-doubao-empty-scan-error"
                          message={doubaoEmptyScanAction.error()}
                          onRetry={startDoubaoEmptyScan}
                          onDismiss={doubaoEmptyScanAction.clearError}
                        />
                      </View>
                    </If>
                    <Each of={source().offers} key={(o) => o.key}>
                      {(o) => (
                        <OfferModels
                          offer={o()}
                          titled={source().offers.length > 1}
                          onPinSource={() => {
                            if (!picked()) {
                              const key = current()?.key;
                              if (key) picked.set(key);
                            }
                          }}
                        />
                      )}
                    </Each>
                  </>
                )}
              </If>
              </If>
            </AppScroll>
          </If>
        </View>
      </View>
      <AddProviderSheet open={adding()} onClose={() => adding.set(false)} onAdded={(providerId) => picked.set(providerId)} />
      <RenameAccountSheet />
    </View>
  );
}
