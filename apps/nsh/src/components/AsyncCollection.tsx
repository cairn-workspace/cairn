import { Text, View } from "nsh";
import { isBootstrapPending, resolveMachineCollectionState, type CollectionState } from "../lib/async-list-state";
import { bootstrapData, connectionState, hostTrayState, localHostBridgeActive } from "../store/app-store";
import { Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { MacButton, SettingsGroup } from "../ui/primitives";
import { EmptyState } from "../ui/search-field";

export function bootstrapPending(): boolean {
  return isBootstrapPending(connectionState(), bootstrapData() !== null);
}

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
            <SkeletonRows count={3} label="正在加载设备…" inGroup />
          </View>
        </SettingsGroup>
      </If>
      <If when={props.state === "empty"}>
        <SettingsGroup>
          <View testID="machines-empty" class="py-8 items-center gap-2.5">
            <Icon name="monitor" size={20} tone="muted" />
            <Text class="text-[13px] font-medium text-foreground">暂无设备</Text>
            <Text class="text-[12px] text-muted-foreground">在目标设备上安装并运行 CLI，配对后将显示在这里。</Text>
            <MacButton testID="machines-empty-add-btn" label="添加设备…" variant="primary" onPress={props.onAdd} />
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
          <SkeletonRows count={2} label="正在加载设备…" />
        </View>
      </If>
      <If when={props.state === "empty"}>
        <EmptyState title="还没有连接电脑" detail="在设置的「设备」里添加一台。" />
      </If>
    </>
  );
}

export function ModelsLoadingRows() {
  return (
    <View testID="models-loading-sources" class="flex-1 justify-center px-6 py-8">
      <SkeletonRows count={4} label="正在加载模型与账号…" />
    </View>
  );
}
