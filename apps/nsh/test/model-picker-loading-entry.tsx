import { mount, setColorScheme, signal, View } from "nsh";
import { ModelPickerControl } from "../src/features/conversation/ModelPickerControl";
import { bootstrapData, connectionState, hostTrayState } from "../src/store/app-store";

setColorScheme("light");
connectionState.set("loading");
bootstrapData.set(null);
hostTrayState.set({
  runner: "starting",
  keepAwake: "when_runner_active",
  lidClosedAvailable: false,
  activeHostId: "this-computer",
  activeOrigin: null,
  machineId: null,
});

const open = signal(true);

mount(() => (
  <View class="w-[1280px] h-[820px] items-center justify-center bg-background">
    <ModelPickerControl
      open={open()}
      onOpenChange={(next) => open.set(next)}
      selectedProvider="antigravity"
      selectedModelId="gemini-helium"
      selectedLabel="Gemini Helium"
      selectedEffort="high"
      onChooseModel={() => {}}
      onChooseEffort={() => {}}
    />
  </View>
));
