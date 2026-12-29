import "../App";
import { effect, keymap } from "nsh";
import { notifyStageCanvasPress, notifyStageScroll } from "../src/lib/stage-portal";
import { dismissToast, toastMessage } from "../src/lib/toast";
import { annotating, bootstrapData, hostTrayState, openTaskApp } from "../src/store/app-store";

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
    f8: () => {
      console.log("[stage-portal-entry] scroll-down fired");
      notifyStageScroll({ deltaY: 80, scrollY: 240, atBottom: false });
    },
    f9: () => {
      console.log("[stage-portal-entry] scroll-up fired");
      notifyStageScroll({ deltaY: -60, scrollY: 180, atBottom: false });
    },
    f10: () => {
      console.log("[stage-portal-entry] canvas-press fired");
      notifyStageCanvasPress();
    },
    f11: () => annotating.set("spec-1"),
    f12: () => openTaskApp("t-app"),
  },
  { when: "always", overFocused: true },
);
