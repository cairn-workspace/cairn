import "../../App";
import { bootstrapData, hostConfig, settingsMachineId } from "../../src/store/app-store";

const timer = setInterval(() => {
  if (!bootstrapData()) return;
  clearInterval(timer);
  const current = hostConfig();
  if (current) {
    hostConfig.set({ ...current, source: "this-computer" });
  }
  settingsMachineId.set("m-mini");
}, 150);
