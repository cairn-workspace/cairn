import { expect, test } from "nsh/test";
import { cleanup, effect } from "nsh";
import * as appFocus from "../src/ui/app-focus";
import { followTaskSteps, taskSteps } from "../src/store/app-store/oar-streams";

test("motionActive pauses when main window is hidden and fires effect cleanup deterministically", () => {
  const api = appFocus as typeof appFocus & {
    motionActive?: () => boolean;
    setMainWindowVisible?: (visible: boolean) => void;
  };
  expect(typeof api.motionActive).toBe("function");
  expect(typeof api.setMainWindowVisible).toBe("function");

  let starts = 0;
  let stops = 0;
  api.setMainWindowVisible!(true);
  effect(() => {
    if (!api.motionActive!()) return;
    starts += 1;
    cleanup(() => {
      stops += 1;
    });
  });

  expect(starts).toBe(1);
  expect(stops).toBe(0);

  api.setMainWindowVisible!(false);
  expect(api.motionActive!()).toBe(false);
  expect(stops).toBe(1);

  api.setMainWindowVisible!(true);
  expect(api.motionActive!()).toBe(true);
  expect(starts).toBe(2);
  expect(stops).toBe(1);

  api.setMainWindowVisible!(false);
  expect(stops).toBe(2);
  api.setMainWindowVisible!(true);
});

test("followTaskSteps prunes stale session entries from taskSteps when sessions stop running", () => {
  taskSteps.set({
    "sess-active": "Running tests",
    "sess-stale-1": "Old step 1",
    "sess-stale-2": "Old step 2",
  });

  followTaskSteps([]);

  expect(taskSteps()).toEqual({});
});
