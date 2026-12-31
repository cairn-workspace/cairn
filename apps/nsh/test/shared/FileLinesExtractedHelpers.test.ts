import { expect, test } from "nsh/test";
import type { CairnMachine, CairnMessage } from "../../src/api/types";
import {
  groupModelSwitchMarksByAnchor,
  resolveComposerPlaceholderKey,
} from "../../src/features/conversation/conversation-timeline";
import { machineSpecLine, onlineNote } from "../../src/features/settings/machines-section-helpers";
import { RIGHT_TAB_DEFS, tabDragOf, tabIconName } from "../../src/features/shell/right-panel-tabs";

const makeMachine = (overrides: Partial<CairnMachine> = {}): CairnMachine => ({
  id: "m1",
  name: "Mac mini",
  online: true,
  lastSeenAt: 0,
  capabilities: {
    osPlatform: "darwin",
    arch: "arm64",
    hardware: { cpuCores: 10, memoryTotalMb: 16384, diskFreeMb: 51200 },
  },
  ...overrides,
} as CairnMachine);

test("machineSpecLine formats platform, arch, and hardware metrics across OS variants", () => {
  const mac = machineSpecLine(makeMachine());
  expect(mac).toContain("macOS");
  expect(mac).toContain("arm64");
  expect(mac).toContain("16");

  const win = machineSpecLine(
    makeMachine({
      capabilities: { osPlatform: "windows", arch: "x64", hardware: { cpuCores: 8 } },
    } as Partial<CairnMachine>),
  );
  expect(win).toContain("Windows");
  expect(win).toContain("x64");

  const empty = machineSpecLine(makeMachine({ capabilities: undefined }));
  expect(empty).toBe("");
});

test("onlineNote summarizes all-online and mixed machine fleets", () => {
  const all = onlineNote([makeMachine({ id: "m1", online: true }), makeMachine({ id: "m2", online: true })]);
  const mixed = onlineNote([makeMachine({ id: "m1", online: true }), makeMachine({ id: "m2", online: false })]);
  expect(all.length).toBeGreaterThan(0);
  expect(mixed.length).toBeGreaterThan(0);
  expect(all).not.toBe(mixed);
});

test("right-panel tab definitions, icons, and drag payload guard stay consistent", () => {
  expect(RIGHT_TAB_DEFS.map((d) => d.id)).toContain("tasks");
  expect(tabIconName("tasks")).toBe("layers");
  expect(tabIconName("output-preview")).toBe("globe");
  expect(tabIconName("mobile-live")).toBe("smartphone");
  expect(tabIconName("new-tab")).toBe("plus");
  expect(tabDragOf({ kind: "right-tab", id: "t1" })).toEqual({ kind: "right-tab", id: "t1" });
  expect(tabDragOf({ kind: "other", id: "t1" })).toBeNull();
  expect(tabDragOf(null)).toBeNull();
});

test("groupModelSwitchMarksByAnchor anchors noise-following marks to prior visible message", () => {
  const msgs: CairnMessage[] = [
    { id: "m1", role: "user", content: "hi", createdAt: 1 },
    { id: "m2", role: "system", content: "noise", createdAt: 2 },
    { id: "m3", role: "assistant", content: "reply", createdAt: 3 },
  ];
  const isNoise = (m: CairnMessage) => m.id === "m2";
  const marks = [
    { viewKey: "v1", afterMessageId: null, id: "s0" },
    { viewKey: "v1", afterMessageId: "m2", id: "s1" },
    { viewKey: "v1", afterMessageId: "m3", id: "s2" },
    { viewKey: "v2", afterMessageId: "m3", id: "other" },
    { viewKey: "v1", afterMessageId: "missing", id: "s3" },
  ];
  const grouped = groupModelSwitchMarksByAnchor(marks, "v1", msgs, isNoise);
  expect(grouped.get(null)?.map((m) => m.id)).toEqual(["s0", "s3"]);
  expect(grouped.get("m1")?.map((m) => m.id)).toEqual(["s1"]);
  expect(grouped.get("m3")?.map((m) => m.id)).toEqual(["s2"]);
});

test("resolveComposerPlaceholderKey covers talk, voice, worker, and compact modes", () => {
  expect(
    resolveComposerPlaceholderKey({
      talkActive: true,
      talkPhase: "speaking",
      talkCanCutIn: true,
      voiceActive: false,
      isWorker: false,
      narrow: false,
    }),
  ).toBe("voiceControls.talkCutInPlaceholder");
  expect(
    resolveComposerPlaceholderKey({
      talkActive: true,
      talkPhase: "speaking",
      talkCanCutIn: false,
      voiceActive: false,
      isWorker: false,
      narrow: false,
    }),
  ).toBe("voiceControls.talkButtonBreakInPlaceholder");
  expect(
    resolveComposerPlaceholderKey({
      talkActive: false,
      talkPhase: "idle",
      talkCanCutIn: false,
      voiceActive: true,
      isWorker: false,
      narrow: false,
    }),
  ).toBe("convPane.placeholderListening");
  expect(
    resolveComposerPlaceholderKey({
      talkActive: false,
      talkPhase: "idle",
      talkCanCutIn: false,
      voiceActive: false,
      isWorker: true,
      narrow: true,
    }),
  ).toBe("convPane.placeholderWorkerCompact");
  expect(
    resolveComposerPlaceholderKey({
      talkActive: false,
      talkPhase: "idle",
      talkCanCutIn: false,
      voiceActive: false,
      isWorker: false,
      narrow: false,
    }),
  ).toBe("convPane.placeholderDefault");
});
