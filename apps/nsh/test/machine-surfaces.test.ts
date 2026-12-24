import { expect, test } from "nsh/test";
import type { CairnMachine, ComputerRecord } from "../src/api/types";
import { machineSurfaces } from "../src/lib/machine-surfaces";

const desktopComputer = (id: string, machineId: string): ComputerRecord => ({
  id,
  kind: "desktop",
  state: "running",
  machine: { id: machineId, name: machineId, online: true },
});

const browserComputer = (id: string, machineId: string, title = "Docs"): ComputerRecord => ({
  id,
  kind: "browser",
  state: "running",
  machine: { id: machineId, name: machineId, online: true },
  activity: { title },
});

const makeMachine = (
  id: string,
  name: string,
  desktop?: { ready: boolean; reason?: string; screenLocked?: boolean },
  online = true,
): CairnMachine => ({
  id,
  name,
  online,
  capabilities: {
    osPlatform: "darwin",
    ...(desktop ? { desktop } : {}),
  },
});

test("hides desktop surface for self machine while keeping terminal", () => {
  const self = makeMachine("m-self", "Mac mini", { ready: true, screenLocked: false });
  const surfaces = machineSurfaces(self, [desktopComputer("d-self", "m-self")], {
    selfMachineId: "m-self",
  });
  expect(surfaces.some((s) => s.id === "desktop")).toBe(false);
  expect(surfaces.some((s) => s.id === "terminal")).toBe(true);
});

test("a machine that never reported its desktop asks for an update", () => {
  const surfaces = machineSurfaces(makeMachine("m-bare", "Build Box"), [desktopComputer("d1", "m-bare")]);
  expect(surfaces.find((s) => s.id === "desktop")).toMatchObject({ available: false, detail: "需要更新这台电脑上的 Cairn" });
});

test("hides desktop surface for headless remote machines", () => {
  const noDisplay = makeMachine("m-nodisp", "CI Linux", { ready: false, reason: "no-display" });
  const unsupported = makeMachine("m-unsup", "FreeBSD", { ready: false, reason: "unsupported-platform" });

  expect(machineSurfaces(noDisplay, [desktopComputer("d2", "m-nodisp")]).some((s) => s.id === "desktop")).toBe(false);
  expect(machineSurfaces(unsupported, [desktopComputer("d3", "m-unsup")]).some((s) => s.id === "desktop")).toBe(false);
});

test("shows desktop surface with lock/permission status for remote GUI machines", () => {
  const unlocked = makeMachine("m-gui", "Studio Mac", { ready: true, screenLocked: false });
  const locked = makeMachine("m-lock", "Office Mac", { ready: true, screenLocked: true });
  const needsPerm = makeMachine("m-perm", "Air", { ready: false, reason: "needs-permission" });

  const unlockedSurface = machineSurfaces(unlocked, [desktopComputer("d-gui", "m-gui")], {
    selfMachineId: "m-other",
  }).find((s) => s.id === "desktop");
  expect(unlockedSurface?.available).toBe(true);
  expect(unlockedSurface?.detail).toBe("已解锁");

  const lockedSurface = machineSurfaces(locked, [desktopComputer("d-lock", "m-lock")], {
    selfMachineId: "m-other",
  }).find((s) => s.id === "desktop");
  expect(lockedSurface?.available).toBe(true);
  expect(lockedSurface?.detail).toBe("已锁屏");

  const permSurface = machineSurfaces(needsPerm, [desktopComputer("d-perm", "m-perm")], {
    selfMachineId: "m-other",
  }).find((s) => s.id === "desktop");
  expect(permSurface?.available).toBe(false);
  expect(permSurface?.detail).toBe("等待系统授权");
});

test("keeps offline machines empty and ignores stopped browsers", () => {
  const offline = makeMachine("m-off", "Old Mac", { ready: true }, false);
  expect(machineSurfaces(offline, [desktopComputer("d-off", "m-off")])).toEqual([]);

  const online = makeMachine("m-on", "Studio Mac", { ready: true });
  const stoppedBrowser: ComputerRecord = {
    ...browserComputer("b-stop", "m-on"),
    state: "stopped",
  };
  const surfaces = machineSurfaces(online, [stoppedBrowser]);
  expect(surfaces.some((s) => s.id === "browser")).toBe(false);
});
