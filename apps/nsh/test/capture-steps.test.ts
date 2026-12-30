import { mkdir, readFile, unlink, writeFile } from "fs/promises";
import { homedir } from "os";
import { expect, test } from "nsh/test";
import {
  type ActiveHandshakeConfig,
  captureStep,
  getCapturePhase,
  isRecordMode,
  resolveActiveHandshake,
  signalTestDoneAndWaitRecorderStop,
  waitForRecorderStart,
} from "./capture-steps";

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? `${dir}${name}` : `${dir}/${name}`;
}

async function withTempDir(
  prefix: string,
  fn: (dir: string) => Promise<void>,
): Promise<void> {
  const dir = `${homedir()}/${prefix}${Date.now()}-${Math.floor(Math.random() * 100000)}`;
  await mkdir(dir, { recursive: true });
  try {
    await fn(dir);
  } finally {
    for (const name of [
      "window-ready.json",
      "recording-started",
      "test-done.json",
      "recording-stopped",
      "capture-manifest.json",
      "01-open-popover.png",
    ]) {
      await unlink(joinPath(dir, name)).catch(() => undefined);
    }
  }
}

test("default handshake config is inactive outside capture runs", async () => {
  expect(getCapturePhase()).toBe("single");
  expect(isRecordMode()).toBe(false);
  expect(await resolveActiveHandshake()).toBe(null);
});

test("waitForRecorderStart writes window-ready.json and blocks until recording-started", async () => {
  await withTempDir("cairn-hs-start-", async (hsDir) => {
    const config: ActiveHandshakeConfig = {
      handshakeDir: hsDir,
      phase: "after",
      shotDir: hsDir,
      stepHoldMs: 50,
      nativeRequired: true,
    };
    let resolved = false;
    const waitPromise = waitForRecorderStart({
      entry: "test.tsx",
      pollMs: 15,
      timeoutMs: 2000,
      config,
    }).then(() => {
      resolved = true;
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(resolved).toBe(false);

    const ready = JSON.parse(await readFile(joinPath(hsDir, "window-ready.json"), "utf8"));
    expect(ready.entry).toBe("test.tsx");
    expect(ready.phase).toBe("after");
    expect(typeof ready.pid).toBe("number");
    expect(typeof ready.timestampMs).toBe("number");

    await writeFile(joinPath(hsDir, "recording-started"), "ok\n");
    await waitPromise;
    expect(resolved).toBe(true);
  });
});

test("signalTestDoneAndWaitRecorderStop writes test-done.json and blocks until recording-stopped", async () => {
  await withTempDir("cairn-hs-stop-", async (hsDir) => {
    const config: ActiveHandshakeConfig = {
      handshakeDir: hsDir,
      phase: "before",
      shotDir: hsDir,
      stepHoldMs: 50,
      nativeRequired: true,
    };
    let resolved = false;
    const stopPromise = signalTestDoneAndWaitRecorderStop({
      pollMs: 15,
      timeoutMs: 2000,
      config,
    }).then(() => {
      resolved = true;
    });

    await new Promise((r) => setTimeout(r, 80));
    expect(resolved).toBe(false);

    const done = JSON.parse(await readFile(joinPath(hsDir, "test-done.json"), "utf8"));
    expect(done.phase).toBe("before");
    expect(typeof done.pid).toBe("number");
    expect(typeof done.timestampMs).toBe("number");

    await writeFile(joinPath(hsDir, "recording-stopped"), "ok\n");
    await stopPromise;
    expect(resolved).toBe(true);
  });
});

test("captureStep writes PNG + capture-manifest.json and holds during recording", async () => {
  await withTempDir("cairn-shot-step-", async (shotDir) => {
    const config: ActiveHandshakeConfig = {
      handshakeDir: shotDir,
      phase: "after",
      shotDir,
      stepHoldMs: 120,
      nativeRequired: true,
    };
    const fakePng = new Uint8Array(2048).fill(7);
    const writtenPaths: string[] = [];
    const target = {
      screenshot: async (path?: string | null) => {
        if (path) {
          writtenPaths.push(path);
          await mkdir(shotDir, { recursive: true });
          await writeFile(path, fakePng);
        }
        return fakePng;
      },
    };

    const t0 = Date.now();
    await captureStep(target, "01-open-popover", {
      label: "Open runner popover",
      settleFrames: 1,
      config,
    });
    const elapsed = Date.now() - t0;

    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(writtenPaths).toEqual([joinPath(shotDir, "01-open-popover.png")]);

    const manifest = JSON.parse(await readFile(joinPath(shotDir, "capture-manifest.json"), "utf8"));
    expect(manifest.phase).toBe("after");
    expect(manifest.steps.length).toBe(1);
    expect(manifest.steps[0].stepId).toBe("01-open-popover");
    expect(manifest.steps[0].label).toBe("Open runner popover");
    expect(manifest.steps[0].phase).toBe("after");
    expect(manifest.steps[0].png).toBe("01-open-popover.png");
    expect(manifest.steps[0].byteLength).toBe(2048);
    expect(typeof manifest.steps[0].timestampMs).toBe("number");
  });
});

test("captureStep throws instead of swallowing errors when nativeRequired=true", async () => {
  await withTempDir("cairn-shot-fail-", async (shotDir) => {
    const config: ActiveHandshakeConfig = {
      handshakeDir: shotDir,
      phase: "after",
      shotDir,
      stepHoldMs: 0,
      nativeRequired: true,
    };
    const target = {
      screenshot: async () => {
        throw new Error("screenshot boom");
      },
    };

    let caught = "";
    try {
      await captureStep(target, "01-broken", { settleFrames: 0, config });
    } catch (err) {
      caught = err instanceof Error ? err.message : String(err);
    }
    expect(caught.includes("screenshot boom")).toBe(true);
  });
});
