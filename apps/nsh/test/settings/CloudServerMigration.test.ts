import { describe, expect, test } from "nsh/test";
import { moveHostData, type MoveHostOptions } from "../../src/api/auth-and-machines";
import {
  buildMoveHostOptions,
  defaultCloudMigrationFormState,
  formatBackupSize,
  resolveBootstrapTargetOrigin,
} from "../../src/features/settings/cloud-migration-form";
import {
  dismissMigrationSummary,
  hostConfig,
  lastMigrationSummary,
  moveToServer,
  occupiedServer,
  replaceOccupiedServer,
} from "../../src/store/app-store";

describe("cloud server migration form and store wiring", () => {
  test("buildMoveHostOptions defaults to safe non-destructive existing-server move with both roles enabled", () => {
    expect(buildMoveHostOptions(defaultCloudMigrationFormState())).toEqual({
      ok: true,
      options: {
        enrollLocalRunner: true,
        enrollTargetRunner: true,
        repointOtherRunners: true,
      },
    });
  });

  test("buildMoveHostOptions supports Scenario 2 runner preset and opting out of runner roles", () => {
    const base = defaultCloudMigrationFormState();
    expect(
      buildMoveHostOptions({
        ...base,
        targetMachineId: "m-mini",
        targetRunnerName: "Mac mini Studio",
        enrollTargetRunner: false,
        enrollLocalRunner: false,
      }),
    ).toEqual({
      ok: true,
      options: {
        targetMachineId: "m-mini",
        targetRunnerName: "Mac mini Studio",
        enrollLocalRunner: false,
        enrollTargetRunner: false,
        repointOtherRunners: true,
      },
    });
  });

  test("buildMoveHostOptions validates bootstrap fields and enforces backup before delete", () => {
    const base = defaultCloudMigrationFormState();
    expect(buildMoveHostOptions({ ...base, autoBootstrap: true, sshTarget: "   " })).toEqual({ ok: false, errorKey: "missingTarget" });
    expect(buildMoveHostOptions({ ...base, autoBootstrap: true, sshTarget: "vps-1", port: "70000" })).toEqual({ ok: false, errorKey: "invalidPort" });
    expect(buildMoveHostOptions({ ...base, autoBootstrap: true, sshTarget: "vps-1", litestreamBucket: "b", litestreamEndpoint: "bad" })).toEqual({ ok: false, errorKey: "invalidEndpoint" });

    const built = buildMoveHostOptions({
      ...base,
      autoBootstrap: true,
      transport: "ssh",
      sshTarget: "203.0.113.10",
      loginUser: "ubuntu",
      port: "2222",
      compactLocalBackup: false,
      deleteLocalAfterVerified: true,
      litestreamBucket: "cairn-backups",
      litestreamPath: "prod/cairn.db",
      litestreamEndpoint: "https://s3.example.com",
      litestreamRegion: "us-west-2",
    });
    expect(built).toEqual({
      ok: true,
      options: {
        enrollLocalRunner: true,
        enrollTargetRunner: true,
        repointOtherRunners: true,
        bootstrapTarget: {
          transport: "ssh",
          target: "203.0.113.10",
          loginUser: "ubuntu",
          port: 2222,
          litestream: {
            bucket: "cairn-backups",
            path: "prod/cairn.db",
            endpoint: "https://s3.example.com",
            region: "us-west-2",
          },
        },
        compactLocalBackup: true,
        deleteLocalAfterVerified: true,
      },
    });
  });

  test("resolveBootstrapTargetOrigin and formatBackupSize normalize inputs", () => {
    expect(resolveBootstrapTargetOrigin("", "my-vps.ts.net")).toBe("http://my-vps.ts.net:8787");
    expect(resolveBootstrapTargetOrigin("cairn.example.com/", "my-vps")).toBe("https://cairn.example.com");
    expect(resolveBootstrapTargetOrigin("http://100.64.0.1:8787/", "my-vps")).toBe("http://100.64.0.1:8787");
    expect(formatBackupSize(512)).toBe("512 B");
    expect(formatBackupSize(2048)).toBe("2.0 KB");
    expect(formatBackupSize(3 * 1024 * 1024)).toBe("3.0 MB");
  });

  test("moveHostData forwards cloud options and returns rich result", async () => {
    const origFetch = globalThis.fetch;
    let capturedBody: Record<string, unknown> | null = null;
    try {
      globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
        capturedBody = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        return new Response(
          JSON.stringify({
            moved: true,
            counts: { projects: 2, tasks: 5, messages: 12 },
            bootstrapped: true,
            targetOrigin: "https://vps.example.com",
            healthVerified: true,
            localBackup: { path: "/Users/me/.cairn/backups/m.tar.gz", bytes: 4096, sha256: "abcdef0123456789" },
            localDataDeleted: true,
            litestream: {
              enabled: true,
              bucket: "cairn-backups",
              restoreDrillTimer: "cairn-litestream-restore-drill.timer",
              recoveryCommand: "litestream restore -o /var/lib/cairn/cairn.db s3://cairn-backups/cairn.db",
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }) as typeof fetch;

      const options: MoveHostOptions = {
        bootstrapTarget: { transport: "tailscale", target: "cairn-vps", litestream: { bucket: "cairn-backups" } },
        compactLocalBackup: true,
        deleteLocalAfterVerified: true,
      };
      const res = await moveHostData(
        { id: "this-computer", name: "Local", url: "http://127.0.0.1:8787", token: "local-tok", source: "this-computer" },
        { url: "https://vps.example.com", token: "remote-tok" },
        options,
      );

      expect(capturedBody).toEqual({
        targetOrigin: "https://vps.example.com",
        targetAuthToken: "remote-tok",
        enrollLocalRunner: true,
        bootstrapTarget: options.bootstrapTarget,
        compactLocalBackup: true,
        deleteLocalAfterVerified: true,
      });
      expect(res.bootstrapped).toBe(true);
      expect(res.localBackup?.sha256).toBe("abcdef0123456789");
      expect(res.litestream?.recoveryCommand).toContain("litestream restore");
    } finally {
      globalThis.fetch = origFetch;
      hostConfig.set(null);
      occupiedServer.set(null);
      dismissMigrationSummary();
    }
  });
});
