import { expect, test } from "nsh/test";
import { STORAGE_KEYS } from "../../src/lib/storage-keys";
import { assertStableAcrossTransition } from "../assert-layout-stability";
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
  await app.waitFor("Queued steer bar and AskUserQuestion approval card are active in the Worker timeline.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  await sleep(800);
  await app.screenshot(`${SHOT_DIR}/01-rich-timeline-coordinator.png`).catch(() => undefined);

  await app.press("worker-row-t1");
  await app.waitFor("conversation-surface-drawer");
  await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
  expect(app.shows("conversation-surface-main")).toBe(true);
  expect(app.shows("conversation-surface-drawer")).toBe(true);
  await assertStableAcrossTransition(
    app,
    {
      siblingTestIds: ["conversation-surface-main", "conversation-surface-drawer"],
      actionButtonTestIds: ["worker-row-t1"],
      tolerancePx: 1,
    },
    async () => {
      await app.press("worker-row-t1");
      await app.waitFor("ConversationSurface rendered cleanly for Worker mode with rich timeline states.");
    },
  );
  await sleep(800);
  await app.screenshot(`${SHOT_DIR}/02-rich-timeline-worker.png`).catch(() => undefined);
});
