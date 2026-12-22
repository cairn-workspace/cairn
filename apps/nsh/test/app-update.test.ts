import { expect, test } from "nsh/test";
import {
  createAppUpdateController,
  IDLE_APP_UPDATE,
  type AppUpdateApi,
  type AppUpdateState,
} from "../src/lib/app-update";

function harness(over: Partial<AppUpdateApi> = {}) {
  const calls = { check: 0, download: 0, restart: 0, quit: 0 };
  const api: AppUpdateApi = {
    check: async () => {
      calls.check += 1;
      return { version: "1.2.0", notes: "修好了", canInstall: true };
    },
    download: async (onProgress) => {
      calls.download += 1;
      onProgress({ received: 50, total: 100 });
      onProgress({ received: 100, total: 100 });
    },
    installAndRestart: async () => {
      calls.restart += 1;
    },
    installOnQuit: async () => {
      calls.quit += 1;
    },
    ...over,
  };
  const states: AppUpdateState[] = [];
  const controller = createAppUpdateController(api, (state) => states.push(state));
  return { calls, states, controller };
}

test("a found update downloads in the background and stops at ready", async () => {
  const { controller, calls, states } = harness();
  await controller.check();
  expect(controller.state()).toEqual({
    phase: "ready",
    version: "1.2.0",
    notes: "修好了",
    progress: 1,
    error: null,
    quitArmed: false,
  });
  expect(calls.check).toBe(1);
  expect(calls.download).toBe(1);
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);
  expect(states[0].phase).toBe("checking");
  expect(states[states.length - 1].phase).toBe("ready");
});

test("nothing to install stays idle and never downloads", async () => {
  const none = harness({ check: async () => null });
  await none.controller.check();
  expect(none.controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(none.calls.download).toBe(0);

  const manual = harness({ check: async () => ({ version: "1.2.0", canInstall: false }) });
  await manual.controller.check();
  expect(manual.controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(manual.calls.download).toBe(0);
});

test("cancelling a download goes back to idle and never installs", async () => {
  let started = false;
  const { controller, calls } = harness({
    download: (_onProgress, signal) =>
      new Promise<void>((_resolve, reject) => {
        started = true;
        signal.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      }),
  });
  const running = controller.check();
  while (!started) await new Promise((resolve) => setTimeout(resolve, 0));
  controller.cancel();
  await running;
  expect(controller.state()).toEqual(IDLE_APP_UPDATE);
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);
});

test("a failed download reports the error and never installs", async () => {
  const { controller, calls } = harness({
    download: async () => {
      throw new Error("网络断了");
    },
  });
  await controller.check();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("网络断了");
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);
});

test("relaunch and install-on-quit only act once the update is ready", async () => {
  const { controller, calls } = harness();
  await controller.relaunch();
  await controller.armQuit();
  expect(calls.restart).toBe(0);
  expect(calls.quit).toBe(0);

  await controller.check();
  expect(controller.state().phase).toBe("ready");

  await controller.armQuit();
  expect(calls.quit).toBe(1);
  expect(controller.state().phase).toBe("ready");
  expect(controller.state().quitArmed).toBe(true);
  expect(calls.restart).toBe(0);
});

test("relaunch installs and restarts once ready", async () => {
  const { controller, calls } = harness();
  await controller.check();
  await controller.relaunch();
  expect(calls.restart).toBe(1);
  expect(controller.state().phase).toBe("installing");
});

test("a failed install-on-quit reports why and does not arm", async () => {
  const { controller } = harness({
    installOnQuit: async () => {
      throw new Error("移不动应用");
    },
  });
  await controller.check();
  await controller.armQuit();
  expect(controller.state().phase).toBe("failed");
  expect(controller.state().error).toBe("移不动应用");
  expect(controller.state().quitArmed).toBe(false);
});

test("a second check while one is running does nothing", async () => {
  let checks = 0;
  let release = () => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { controller } = harness({
    check: async () => {
      checks += 1;
      await gate;
      return { version: "1.2.0", canInstall: true };
    },
  });
  const first = controller.check();
  await controller.check();
  release();
  await first;
  expect(checks).toBe(1);
});
