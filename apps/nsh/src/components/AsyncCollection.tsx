import { Text, View } from "nsh";
import { t } from "../i18n";
import { isBootstrapPending, isModelsAccountsPending, resolveMachineCollectionState, type CollectionState } from "../lib/async-list-state";
import { bootstrapData, connectionState, hostTrayState, localHostBridgeActive, SERVER_HOST_ID } from "../store/app-store";
import { EmptyLine } from "../ui/feedback";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MacButton, SettingsGroup } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";

export function machineCollectionState(count: number): CollectionState {
  return resolveMachineCollectionState({
    connectionState: connectionState(),
    hasBootstrap: bootstrapData() !== null,
    localBridgeActive: localHostBridgeActive(),
    localRunnerState: hostTrayState()?.runner ?? null,
    count,
  });
}

export function MachinesEmptyOrLoading(props: { state: CollectionState; onAdd: () => void }) {
  return (
    <>
      <If when={props.state === "loading"}>
        <SettingsGroup>
          <View testID="machines-loading" class="px-3 py-2">
            <SkeletonRows count={3} label={t("asyncCollection.loadingDevices")} inGroup />
          </View>
        </SettingsGroup>
      </If>
      <If when={props.state === "empty"}>
        <SettingsGroup>
          <View testID="machines-empty" class="py-8 items-center gap-2.5">
            <Icon name="monitor" size={20} tone="muted" />
            <Text class="text-[13px] font-medium text-foreground">{t("asyncCollection.noDevices")}</Text>
            <Text class="text-[12px] text-muted-foreground">{t("asyncCollection.noDevicesHint")}</Text>
            <MacButton testID="machines-empty-add-btn" label={t("asyncCollection.addDevice")} variant="primary" onPress={props.onAdd} />
          </View>
        </SettingsGroup>
      </If>
    </>
  );
}

export function DevicesEmptyOrLoading(props: { state: CollectionState }) {
  return (
    <>
      <If when={props.state === "loading"}>
        <View testID="computers-loading" class="px-2 py-2">
          <SkeletonRows count={2} label={t("asyncCollection.loadingDevices")} />
        </View>
      </If>
      <If when={props.state === "empty"}>
        <EmptyState title={t("asyncCollection.noComputers")} detail={t("asyncCollection.noComputersHint")} />
      </If>
    </>
  );
}

export function ModelsLoadingRows() {
  return (
    <View testID="models-loading-sources" class="flex-1 justify-center px-6 py-8">
      <SkeletonRows count={4} label={t("asyncCollection.loadingModels")} />
    </View>
  );
}

export function modelsAccountsPending(): boolean {
  const machines = (bootstrapData()?.machines ?? []).filter((m) => m.id !== SERVER_HOST_ID);
  return isModelsAccountsPending({
    connectionState: connectionState(),
    hasBootstrap: bootstrapData() !== null,
    localBridgeActive: localHostBridgeActive(),
    localRunnerState: hostTrayState()?.runner ?? null,
    machines,
  });
}

export function VendorAccountsEmptyOrLoading(props: { pending: boolean }) {
  return (
    <>
      <If when={props.pending}>
        <View testID="models-loading-accounts" class="py-2">
          <SkeletonRows count={2} label={t("asyncCollection.loadingModels")} />
        </View>
      </If>
      <If when={!props.pending}>
        <EmptyLine testID="models-empty-accounts" text={t("models.emptyAccounts")} class="py-2" />
      </If>
    </>
  );
}
