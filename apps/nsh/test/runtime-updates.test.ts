import { describe, expect, test } from "nsh/test";
import {
  collectActiveRuntimeUpdates,
  collectPendingRuntimeUpdates,
  computeCrossMachineRuntimeUnion,
  pendingUpdatesFingerprint,
  runtimeUpdateSummaryProgress,
} from "../src/lib/runtime-updates";

describe("runtime-updates helpers", () => {
  test("collects and deduplicates updates across online machines from modelSources, runtimes, and devin without filtering by usage", () => {
    const updates = collectPendingRuntimeUpdates({
      machines: [
        {
          id: "m-mac",
          name: "Mac",
          online: true,
          capabilities: {
            runtimes: [
              {
                runtime: "claude",
                installState: "available",
                version: "2.1.358",
                availableVersion: "2.1.359",
                authState: "logged_in",
              },
              {
                runtime: "codex",
                installState: "available",
                version: "0.180.0",
                availableVersion: "0.181.0",
                authState: "logged_out",
                progress: {
                  stageIndex: 0,
                  totalStages: 1,
                  step: "download",
                  phase: "progress",
                  completed: 50,
                  total: 100,
                  unit: "percent",
                },
              },
              {
                runtime: "opencode",
                installState: "available",
                version: "2.5.1",
                availableVersion: "2.5.1",
                authState: "unsupported",
              },
            ],
            devin: {
              installed: true,
              version: "3000.0.1",
              update: { installedVersion: "3000.0.1", availableVersion: "3000.0.2", phase: "idle" },
            },
          },
        },
        {
          id: "m-offline",
          name: "Offline Box",
          online: false,
          capabilities: {
            runtimes: [
              {
                runtime: "claude",
                installState: "available",
                version: "2.1.350",
                availableVersion: "2.1.359",
                authState: "logged_in",
              },
            ],
          },
        },
      ],
      modelSources: {
        sources: [
          {
            runtime: "claude-code",
            machineId: "m-mac",
            version: "2.1.358",
            runtimeUpdate: { installedVersion: "2.1.358", availableVersion: "2.1.359", phase: "idle" },
          },
          {
            runtime: "claude-code",
            machineId: "m-offline",
            version: "2.1.350",
            runtimeUpdate: { installedVersion: "2.1.350", availableVersion: "2.1.359", phase: "idle" },
          },
        ],
      },
    });

    expect(updates.map((u) => u.key)).toEqual(["m-mac:claude", "m-mac:codex", "m-mac:devin"]);
    expect(updates.find((u) => u.runtime === "claude")?.updateTarget).toBe("claude-code");
    expect(updates.find((u) => u.runtime === "codex")?.phase).toBe("updating");
    expect(pendingUpdatesFingerprint(updates)).toBe(
      "m-mac:claude@2.1.359|m-mac:codex@0.181.0|m-mac:devin@3000.0.2",
    );
  });

  test("computes active runtime updates and average completion share", () => {
    const active = collectActiveRuntimeUpdates([
      {
        id: "m-1",
        name: "Mac",
        online: true,
        capabilities: {
          runtimes: [
            {
              runtime: "claude",
              installState: "available",
              authState: "logged_in",
              progress: {
                stageIndex: 0,
                totalStages: 1,
                step: "download",
                phase: "progress",
                completed: 40,
                total: 100,
                unit: "percent",
              },
            },
            {
              runtime: "codex",
              installState: "available",
              authState: "logged_in",
              progress: {
                stageIndex: 0,
                totalStages: 1,
                step: "install",
                phase: "progress",
                completed: 80,
                total: 100,
                unit: "percent",
              },
            },
            {
              runtime: "devin",
              installState: "available",
              authState: "logged_in",
              progress: {
                stageIndex: 0,
                totalStages: 1,
                step: "done",
                phase: "completed",
              },
            },
          ],
        },
      },
    ]);

    expect(active.map((a) => a.runtime)).toEqual(["claude", "codex"]);
    expect(runtimeUpdateSummaryProgress(active)).toBeCloseTo(0.6, 5);
    expect(runtimeUpdateSummaryProgress([])).toBeNull();
  });

  test("computeCrossMachineRuntimeUnion picks max semver across online desktop machines, skips installable:false, and splits doubao into extraTargets", () => {
    const plan = computeCrossMachineRuntimeUnion([
      {
        id: "m-mac",
        name: "Mac",
        online: true,
        capabilities: {
          osPlatform: "darwin",
          runtimes: [
            { runtime: "claude", installState: "available", version: "2.1.358", availableVersion: "2.1.359", authState: "logged_in" },
            { runtime: "codex", installState: "available", version: "0.180.0", authState: "logged_in" },
            { runtime: "doubao", installState: "available", version: "2.42.1", authState: "logged_in" },
          ],
        },
      },
      {
        id: "m-linux",
        name: "Ubuntu",
        online: true,
        capabilities: {
          osPlatform: "linux",
          runtimes: [
            { runtime: "codex", installState: "available", version: "0.181.0", authState: "logged_in" },
            { runtime: "doubao", installState: "not_found", installable: false, authState: "unsupported" },
          ],
        },
      },
      {
        id: "m-win",
        name: "Windows",
        online: true,
        capabilities: {
          osPlatform: "win32",
          runtimes: [
            { runtime: "claude", installState: "available", version: "2.1.358", authState: "logged_in" },
          ],
        },
      },
      {
        id: "m-offline",
        name: "Offline",
        online: false,
        capabilities: {
          osPlatform: "linux",
          runtimes: [
            { runtime: "opencode", installState: "available", version: "9.9.9", authState: "unsupported" },
          ],
        },
      },
    ]);

    expect(plan.eligibleMachineCount).toBe(3);
    expect(plan.unionRuntimes.map((u) => `${u.runtime}@${u.targetVersion}`)).toEqual([
      "claude@2.1.359",
      "codex@0.181.0",
      "doubao@2.42.1",
    ]);
    expect(plan.desiredHarnessVersions).toEqual({
      claude: { version: "2.1.359" },
      codex: { version: "0.181.0" },
    });
    expect(plan.gaps.map((g) => `${g.machineId}:${g.runtime}:${g.kind}`)).toEqual([
      "m-linux:claude:missing",
      "m-mac:codex:outdated",
      "m-win:codex:missing",
      "m-win:doubao:missing",
    ]);
    // Ubuntu explicitly marks doubao installable: false so it is excluded.
    expect(plan.gaps.some((g) => g.machineId === "m-linux" && g.runtime === "doubao")).toBe(false);
    expect(plan.extraTargets.map((g) => g.key)).toEqual(["m-win:doubao"]);
    expect(plan.affectedMachineIds).toEqual(["m-linux", "m-mac", "m-win"]);

    // Single online machine returns empty union plan.
    expect(
      computeCrossMachineRuntimeUnion([
        { id: "only", name: "Only", online: true, capabilities: { osPlatform: "darwin", runtimes: [] } },
      ]).gaps,
    ).toEqual([]);
  });
});
