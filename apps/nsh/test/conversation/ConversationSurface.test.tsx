import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { open } from "../open-app";
import { createRichTimelineFixture } from "./rich-timeline-fixture";

const SHOT_DIR = process.env.CAIRN_SHOT_DIR || process.env.NSH_SHOT_DIR || "dist/nsh-screenshots";
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("ConversationPane and TaskThreadTab render richTimelineFixture through shared ConversationSurface", async () => {
  const fixture = createRichTimelineFixture();
  const app = await open("../../App.tsx", {
    platform: "macos",
    width: 1180,
    height: 760,
    storage: { [STORAGE_KEYS.ONBOARDING_DONE]: "1" },
    network: {
      ...fixture.network,
    },
  });

  await app.waitFor("conversation-surface-main");
  await app.waitFor("All checks are green on main.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  await sleep(600);
  await app.screenshot(`${SHOT_DIR}/01-rich-timeline-coordinator.png`).catch(() => undefined);

  await app.press("worker-row-t1");
  await app.waitFor("conversation-surface-drawer");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  expect(app.shows("conversation-surface-drawer")).toBe(true);
  await sleep(600);
  await app.screenshot(`${SHOT_DIR}/02-rich-timeline-worker.png`).catch(() => undefined);
});
