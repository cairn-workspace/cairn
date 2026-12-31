import "../App";
import { effect, keymap } from "nsh";
import { dismissToast, toastMessage } from "../src/lib/toast";
import { bootstrapData, hostTrayState, selectionQuote } from "../src/store/app-store";

effect(() => {
  if (!bootstrapData() || hostTrayState() !== null) return;
  hostTrayState.set({
    runner: "on",
    keepAwake: "off",
    lidClosedAvailable: false,
    activeHostId: "https://cairn.test",
    activeOrigin: "https://cairn.test",
    machineId: "m1",
  });
});

effect(() => {
  const msg = toastMessage();
  if (!msg) return;
  if (msg.includes("local server runtime") || msg.includes("本机的 Cairn 没能启动")) {
    dismissToast();
  }
});

keymap.bind(
  {
    f7: () =>
      selectionQuote.set({
        source: "main",
        text: "这是一段用于验收划词提问的助手回复",
        pageBounds: { origin: { x: 460, y: 240 }, size: { width: 240, height: 24 } },
      }),
  },
  { when: "always", overFocused: true },
);
