import { Text, View } from "nsh";
import { toastMessage } from "../store/app-store";
import { ELEVATION } from "../ui/surface-tokens";

export function ToastBanner() {
  return (
    <If when={toastMessage()}>
      <View
        class={`max-w-[80%] rounded-lg bg-primary px-3.5 py-1.5 ${ELEVATION.floating}`}
        style={{ position: "absolute", bottom: 72, alignSelf: "center" }}
      >
        <Text class="text-[13px] font-medium text-primary-foreground">{toastMessage()}</Text>
      </View>
    </If>
  );
}
