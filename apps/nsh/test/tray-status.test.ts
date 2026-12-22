import { expect, test } from "nsh/test";
import type { CairnMachine, ProviderModelGroup } from "../src/api/types";
import { buildTrayStatus } from "../src/lib/tray-status";
import { computeTrayPopoverOrigin } from "../src/ui/floating-primitives";

test("buildTrayStatus merges opencode offers, reflects paused machines, and formats account quotas", () => {
  const catalog: ProviderModelGroup[] = [
    { key: "favorites", vendor: "favorites", label: "常用", models: [{ id: "codex:m1", provider: "codex", modelId: "m1", label: "M1" }] },
    { key: "opencode-go", vendor: "opencode-go", label: "OpenCode Go", runnable: true, models: [{ id: "opencode-go:d1", provider: "opencode-go", modelId: "d1", label: "DS" }] },
    { key: "opencode", vendor: "opencode", label: "OpenCode", runnable: true, models: [{ id: "opencode:o1", provider: "opencode", modelId: "o1", label: "O1" }] },
    { key: "codex", vendor: "codex", label: "Codex", runnable: true, models: [{ id: "codex:gpt-6", provider: "codex", modelId: "gpt-6", label: "GPT-6" }] },
    { key: "antigravity", vendor: "antigravity", label: "Antigravity", runnable: true, models: [{ id: "antigravity:g1", provider: "antigravity", modelId: "g1", label: "G1" }] },
    { key: "grok", vendor: "grok", label: "Grok", runnable: false, models: [{ id: "grok:gr1", provider: "grok", modelId: "gr1", label: "Gr1" }] },
  ];
  const machines: CairnMachine[] = [
    {
      id: "m-remote",
      name: "tw-dev",
      online: true,
      acceptsAutoDispatch: false,
      capabilities: { osPlatform: "linux" },
    },
    {
      id: "m-self",
      name: "Ian's Mac mini",
      kind: "local",
      online: true,
      running: [{ threadId: "t1", title: "build" }],
      capabilities: {
        osPlatform: "darwin",
        accounts: {
          codex: {
            accounts: [
              {
                id: "c1",
                identity: "ian@cairne.org",
                state: "signed-in",
                usage: {
                  windows: [
                    { id: "w1", durationMs: 18000000, usedPercent: 0 },
                    { id: "w2", durationMs: 604800000, usedPercent: 88 },
                  ],
                },
              },
            ],
          },
          antigravity: {
            accounts: [{ id: "g1", identity: "g@cairne.org", state: "limited" }],
          },
        },
      },
    },
  ];
  const status = buildTrayStatus({
    catalog,
    machines,
    hosts: machines,
    selfMachineId: "m-self",
  });
  expect(status.providers.map((p) => p.key)).toEqual(["opencode", "codex", "antigravity", "grok"]);
  expect(status.providers.find((p) => p.key === "opencode")?.modelCount).toBe(2);
  expect(status.providers.find((p) => p.key === "antigravity")?.statusText).toBe("额度用完");
  expect(status.providers.find((p) => p.key === "grok")?.statusText).toBe("不可用");
  expect(status.selfMachine?.id).toBe("m-self");
  expect(status.machines.map((m) => [m.id, m.isSelf, m.statusText])).toEqual([
    ["m-self", true, "运行中 1"],
    ["m-remote", false, "已暂停派单"],
  ]);
  expect(status.onlineMachineCount).toBe(2);
  expect(status.accounts.length).toBe(2);
  const firstAccount = status.accounts[0];
  expect(firstAccount?.vendor).toBe("codex");
  expect(firstAccount?.statusText).toBe("剩 12%");
  expect(firstAccount?.tone).toBe("waiting");
  const secondAccount = status.accounts[1];
  expect(secondAccount?.vendor).toBe("antigravity");
  expect(secondAccount?.statusText).toBe("额度用完");
  expect(secondAccount?.tone).toBe("waiting");
});

test("computeTrayPopoverOrigin centers under anchor and clamps within display", () => {
  const display = { origin: { x: 0, y: 0 }, size: { width: 1440, height: 900 } };
  const rightEdge = computeTrayPopoverOrigin(
    { origin: { x: 1380, y: 0 }, size: { width: 28, height: 24 } },
    { width: 348, height: 420 },
    display,
  );
  expect(rightEdge).toEqual({ x: 1082, y: 30 });
  const fallback = computeTrayPopoverOrigin(null, { width: 348, height: 420 }, display);
  expect(fallback).toEqual({ x: 1082, y: 16 });
});

test("a tray icon at the bottom of the screen opens its popover above it", () => {
  const display = { origin: { x: 0, y: 0 }, size: { width: 1920, height: 1032 } };
  const icon = { origin: { x: 1650, y: 980 }, size: { width: 24, height: 24 } };
  const at = computeTrayPopoverOrigin(icon, { width: 348, height: 616 }, display);
  expect(at.y + 616).toBeLessThanOrEqual(980);
});
