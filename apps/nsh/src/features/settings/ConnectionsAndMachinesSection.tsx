import { View } from "nsh";
import { settingsMachineId } from "../../store/app-store";
import { AppUpdateGroup } from "./AppUpdateRow";
import { MachinesSection } from "./MachinesSection";
import { RemoteAccessSection, ServerConnectionGroup } from "./RemoteSection";

export function ConnectionsAndMachinesSection(props: { onManageAccounts: () => void }) {
  const drilled = () => Boolean(settingsMachineId());

  return (
    <View testID="connections-and-machines-section" class="gap-5">
      <If when={!drilled()}>
        <ServerConnectionGroup />
      </If>
      <MachinesSection onManageAccounts={props.onManageAccounts} />
      <If when={!drilled()}>
        <AppUpdateGroup />
        <RemoteAccessSection />
      </If>
    </View>
  );
}
